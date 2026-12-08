import { NextRequest, NextResponse } from "next/server";
import { replyToComment, sendPrivateReply } from "@/lib/facebook";
import { database as supabase } from "@/lib/server-database";
import { generateSmartCommentReply } from "@/lib/gemini";

export const maxDuration = 60;

const DEFAULT_PAGE_ID = process.env.FB_DEFAULT_PAGE_ID || "";
const DEFAULT_PAGE_TOKEN = process.env.FB_PAGE_ACCESS_TOKEN || "";

export interface CommentActivity {
  commentId: string;
  postId: string;
  pageId: string;
  pageName: string;
  senderName: string;
  senderId?: string;
  message: string;
  createdTime: string;
  hasReplied: boolean;
  replyText?: string;
  dmSent?: boolean;
  dmError?: string;
  permalink?: string;
}

const repliedCommentIds = new Set<string>();

export async function GET(req: NextRequest) {
  try {
    // 1. Fetch all page settings and active statuses from Supabase
    const { data: allSettings } = await supabase.from("bot_settings").select("*");

    const settingsMap = new Map<string, any>();
    let memberPages: Array<{ id: string; name: string; accessToken?: string }> = [];

    if (Array.isArray(allSettings)) {
      allSettings.forEach((row) => {
        if (row.id === "vst_members") {
          try {
            const members = JSON.parse(row.dm_template);
            if (Array.isArray(members)) {
              members.forEach((m: any) => {
                if (m.botEnabled === false || m.status === "Disabled") return;
                if (Array.isArray(m.pages)) {
                  m.pages.forEach((p: any) => {
                    if (p.accessToken) {
                      memberPages.push({
                        id: p.id,
                        name: p.name,
                        accessToken: p.accessToken,
                      });
                    }
                  });
                }
              });
            }
          } catch {}
        } else {
          settingsMap.set(row.id, row);
        }
      });
    }

    // Check Global Member Lock: If Super Admin has disabled Members Bot Access, don't scan member pages!
    const memberLockRow = settingsMap.get("vst_members_lock");
    const membersGlobalEnabled = memberLockRow ? memberLockRow.is_active !== false : true;
    if (!membersGlobalEnabled) {
      console.log("[Auto-Scanner] Members bot access is globally locked by Super Admin. Excluding member pages.");
      memberPages = [];
    }

    // Master kill switch check: "default" row & Super Admin "vst_ai_knowledge" row
    const defaultSetting = settingsMap.get("default");
    const knowledgeSetting = settingsMap.get("vst_ai_knowledge");
    const masterActive =
      (defaultSetting ? defaultSetting.is_active !== false : true) &&
      (knowledgeSetting ? knowledgeSetting.is_active !== false : true);

    if (!masterActive) {
      return NextResponse.json({
        status: "BOT_PAUSED",
        message: "Bot is globally paused by Master Switch",
        activities: [],
        repliesSent: 0,
        totalComments: 0,
      });
    }

    // Check AI smart comment reply settings & saved reply templates / auto-DM maps
    const parseSettingsMap = (id: string): Record<string, any> => {
      const raw = settingsMap.get(id)?.dm_template;
      if (!raw) return {};
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : {};
      } catch {
        return {};
      }
    };
    const aiReplyMap: Record<string, boolean> = parseSettingsMap("vst_ai_settings");
    const replyTemplatesMap: Record<string, string[]> = parseSettingsMap("vst_reply_templates");
    const autoDmMap: Record<string, boolean> = parseSettingsMap("vst_auto_dm_settings");
    const keywordsMap: Record<string, string> = parseSettingsMap("vst_keywords");

    // 2. Build list of pages to scan
    const pagesToScan: Array<{
      id: string;
      name: string;
      accessToken: string;
      isActive: boolean;
      replyTemplates?: string[];
      dmTemplate?: string;
      autoDm?: boolean;
      keywords?: string;
      aiReplyEnabled?: boolean;
    }> = [];

    const defaultTemplatesList: string[] =
      Array.isArray(replyTemplatesMap["default"]) && replyTemplatesMap["default"].length > 0
        ? replyTemplatesMap["default"].filter((t: any) => typeof t === "string" && t.trim())
        : Array.isArray(settingsMap.get("default")?.reply_templates)
        ? settingsMap.get("default").reply_templates.filter((t: any) => typeof t === "string" && t.trim())
        : [];

    const getAutoDmForPage = (pid: string): boolean => {
      if (typeof autoDmMap[pid] === "boolean") return autoDmMap[pid];
      if (typeof autoDmMap["default"] === "boolean") return autoDmMap["default"];
      const ps = settingsMap.get(pid);
      if (typeof ps?.auto_dm_enabled === "boolean") return ps.auto_dm_enabled;
      return true;
    };

    const getDmTemplateForPage = (pid: string, fallback: string): string => {
      const pageDm = settingsMap.get(pid)?.dm_template;
      if (pageDm && pageDm !== "LOCKED_BY_ADMIN") return pageDm;
      const defDm = settingsMap.get("default")?.dm_template;
      if (defDm && defDm !== "LOCKED_BY_ADMIN") return defDm;
      return fallback;
    };

    if (DEFAULT_PAGE_ID && DEFAULT_PAGE_TOKEN) {
      const defPageTemplates: string[] =
        Array.isArray(replyTemplatesMap[DEFAULT_PAGE_ID]) && replyTemplatesMap[DEFAULT_PAGE_ID].length > 0
          ? replyTemplatesMap[DEFAULT_PAGE_ID].filter((t: any) => typeof t === "string" && t.trim())
          : Array.isArray(settingsMap.get(DEFAULT_PAGE_ID)?.reply_templates)
          ? settingsMap.get(DEFAULT_PAGE_ID).reply_templates.filter((t: any) => typeof t === "string" && t.trim())
          : [];
      pagesToScan.push({
        id: DEFAULT_PAGE_ID,
        name: "Default Page",
        accessToken: DEFAULT_PAGE_TOKEN,
        isActive: settingsMap.has(DEFAULT_PAGE_ID)
          ? settingsMap.get(DEFAULT_PAGE_ID).is_active !== false
          : true,
        replyTemplates: defPageTemplates.length > 0 ? defPageTemplates : defaultTemplatesList,
        dmTemplate: getDmTemplateForPage(DEFAULT_PAGE_ID, ""),
        autoDm: getAutoDmForPage(DEFAULT_PAGE_ID),
        keywords: typeof keywordsMap[DEFAULT_PAGE_ID] === "string"
          ? keywordsMap[DEFAULT_PAGE_ID]
          : typeof keywordsMap["default"] === "string"
          ? keywordsMap["default"]
          : "",
        aiReplyEnabled:
          typeof aiReplyMap[DEFAULT_PAGE_ID] === "boolean"
            ? aiReplyMap[DEFAULT_PAGE_ID]
            : typeof aiReplyMap["default"] === "boolean"
            ? aiReplyMap["default"]
            : false,
      });
    }

    // Add member pages with their individual tokens and toggle states
    for (const mp of memberPages) {
      if (mp.id === DEFAULT_PAGE_ID) continue; // avoid duplicate
      const pageSetting = settingsMap.get(mp.id);
      const isPageActive = pageSetting ? pageSetting.is_active !== false : true;
      const pageTemplates: string[] =
        Array.isArray(replyTemplatesMap[mp.id]) && replyTemplatesMap[mp.id].length > 0
          ? replyTemplatesMap[mp.id].filter((t: any) => typeof t === "string" && t.trim())
          : Array.isArray(pageSetting?.reply_templates)
          ? pageSetting.reply_templates.filter((t: any) => typeof t === "string" && t.trim())
          : [];
      if (mp.accessToken) {
        pagesToScan.push({
          id: mp.id,
          name: mp.name,
          accessToken: mp.accessToken,
          isActive: isPageActive,
          replyTemplates:
            pageTemplates.length > 0
              ? pageTemplates
              : defaultTemplatesList.length > 0
              ? defaultTemplatesList
              : [`សួស្ដី {name}! 😊 អរគុណសម្រាប់ការចាប់អារម្មណ៍លើទំព័រ ${mp.name}។ ខ្ញុំបានផ្ញើព័ត៌មានលម្អិតជូនបងហើយណា 💬👉 https://m.me/${mp.id}`],
          dmTemplate: getDmTemplateForPage(
            mp.id,
            `សួស្ដីបង {name}! 🌸 អរគុណដែលបាន comment លើទំព័រ ${mp.name}។ តើបងចង់ដឹងព័ត៌មានលម្អិត ឬតម្លៃផលិតផលដែរទេ? ខ្ញុំអាចជួយផ្ដល់ការប្រឹក្សាជូនបងបានភ្លាមៗណា! 💬✨`
          ),
          autoDm: getAutoDmForPage(mp.id),
          keywords: typeof keywordsMap[mp.id] === "string"
            ? keywordsMap[mp.id]
            : typeof keywordsMap["default"] === "string"
            ? keywordsMap["default"]
            : "",
          aiReplyEnabled:
            typeof aiReplyMap[mp.id] === "boolean"
              ? aiReplyMap[mp.id]
              : typeof aiReplyMap["default"] === "boolean"
              ? aiReplyMap["default"]
              : false,
        });
      }
    }

    const allActivities: CommentActivity[] = [];
    let repliesSent = 0;
    let dmSentCount = 0;
    let dmFailedCount = 0;
    let totalComments = 0;
    let tokenErrorPages = 0;
    let tokenErrorSample = "";
    const seenCommentIds = new Set<string>();

    // Preload already-replied comment IDs from Supabase for fast deduplication
    try {
      const { data: existingComments } = await supabase
        .from("comments")
        .select("id")
        .limit(1000);
      if (Array.isArray(existingComments)) {
        existingComments.forEach((row: any) => {
          if (row?.id) repliedCommentIds.add(String(row.id));
        });
      }
    } catch {}

    // 3. Scan active pages in parallel batches (Feed + Videos + Reels) with a 25s time budget
    // so Vercel never hits 504 timeout even with 30+ pages or comment backlogs.
    const activePagesToScan = pagesToScan.filter((p) => p.isActive);
    const BATCH_SIZE = 10;
    const DEADLINE_MS = Date.now() + 25000;

    for (let b = 0; b < activePagesToScan.length; b += BATCH_SIZE) {
      if (Date.now() > DEADLINE_MS) {
        console.log("[Auto-Scanner] Time budget reached; returning collected results cleanly.");
        break;
      }
      const batch = activePagesToScan.slice(b, b + BATCH_SIZE);
      await Promise.all(
        batch.map(async (page) => {
          try {
            const fields = "id,permalink_url,comments.limit(20){id,message,from,created_time,comments{id,message,from,created_time}}";
            const [feedRes, videosRes, reelsRes] = await Promise.all([
              fetch(
                `https://graph.facebook.com/v21.0/${page.id}/feed?fields=${fields}&limit=10&access_token=${page.accessToken}`,
                { cache: "no-store" }
              ).then((r) => r.json()).catch(() => ({})),
              fetch(
                `https://graph.facebook.com/v21.0/${page.id}/videos?fields=${fields}&limit=10&access_token=${page.accessToken}`,
                { cache: "no-store" }
              ).then((r) => r.json()).catch(() => ({})),
              fetch(
                `https://graph.facebook.com/v21.0/${page.id}/video_reels?fields=${fields}&limit=10&access_token=${page.accessToken}`,
                { cache: "no-store" }
              ).then((r) => r.json()).catch(() => ({})),
            ]);

            const graphErr = feedRes?.error || videosRes?.error || reelsRes?.error;
            if (graphErr && (!Array.isArray(feedRes?.data) && !Array.isArray(videosRes?.data) && !Array.isArray(reelsRes?.data))) {
              tokenErrorPages++;
              if (!tokenErrorSample) {
                const errCode = graphErr.code ? `(#${graphErr.code}${graphErr.error_subcode ? `/${graphErr.error_subcode}` : ""}) ` : "";
                tokenErrorSample = `${errCode}${graphErr.message || "Facebook Graph API error"}`;
              }
              return;
            }

            const postsList: any[] = [
              ...(Array.isArray(feedRes?.data) ? feedRes.data : []),
              ...(Array.isArray(videosRes?.data) ? videosRes.data : []),
              ...(Array.isArray(reelsRes?.data) ? reelsRes.data : []),
            ];

            if (postsList.length === 0) {
              return;
            }

            for (const post of postsList) {
              if (post.comments && Array.isArray(post.comments.data)) {
                for (const c of post.comments.data) {
                  const commentId = c.id;
                  if (!commentId || seenCommentIds.has(commentId)) continue;
                  seenCommentIds.add(commentId);

                  const senderId = c.from?.id;
                  const senderName = c.from?.name || "អតិថិជន Facebook";
                  const messageText = (c.message || "").trim();

                  // Skip if comment is from page itself or is an @followers/@highlight tag or empty sticker from page
                  if (
                    senderId === page.id ||
                    messageText === page.name ||
                    messageText.toLowerCase().startsWith("@followers") ||
                    messageText.toLowerCase().startsWith("@highlight")
                  ) {
                    continue;
                  }

                  totalComments++;

                  // Check if page already replied
                  const pageReplyObj = c.comments?.data?.find(
                    (subC: { from?: { id?: string } }) => subC.from?.id === page.id
                  );
                  const hasAnyReply = Boolean(c.comments?.data && c.comments.data.length > 0);
                  const hasPageReply = Boolean(pageReplyObj) || hasAnyReply || repliedCommentIds.has(commentId);

                  // Sync lead into Supabase customers only for new unreplied comments to keep scans fast
                  if (!hasPageReply && senderId && senderName && senderName !== "Customer" && senderName !== "អតិថិជន" && senderName !== "អតិថិជន Facebook") {
                    try {
                      await supabase.from("customers").upsert(
                        {
                          fb_user_id: senderId,
                          name: senderName,
                          source_page_id: page.id,
                          last_activity_at: c.created_time || new Date().toISOString(),
                        },
                        { onConflict: "fb_user_id" }
                      );
                    } catch {}
                  }

                  // Reply immediately if no reply yet (including sticker/photo comments)
                  let dmSentThisComment: boolean | undefined = undefined;
                  let dmErrorThisComment: string | undefined = undefined;
                  let replyMessageUsed: string | undefined = undefined;

                  // Respect Keywords Filter (if configured, only reply/DM matching comments)
                  const rawKeywords = page.keywords?.trim() || "";
                  let matchesKeywords = true;
                  if (rawKeywords.length > 0) {
                    const keywordList = rawKeywords
                      .split(",")
                      .map((k: string) => k.trim().toLowerCase())
                      .filter((k: string) => k.length > 0);
                    if (keywordList.length > 0) {
                      const commentLower = messageText.toLowerCase();
                      matchesKeywords = keywordList.some((kw: string) => commentLower.includes(kw));
                    }
                  }

                  if (!hasPageReply && matchesKeywords && Date.now() <= DEADLINE_MS) {
                    const userTag = senderId
                      ? `@[${senderId}]`
                      : senderName && senderName !== "Customer" && senderName !== "អតិថិជន" && senderName !== "អតិថិជន Facebook"
                      ? `@${senderName}`
                      : "បង";

                    let replyMessage = "";
                    if (page.aiReplyEnabled) {
                      try {
                        const aiReply = await generateSmartCommentReply({
                          pageName: page.name,
                          pageId: page.id,
                          senderName: senderName,
                          senderId: senderId,
                          userComment: messageText,
                        });
                        if (aiReply) {
                          replyMessage = aiReply;
                        }
                      } catch (aiErr) {
                        console.error("[Auto-Scanner] Gemini AI error, falling back to static template:", aiErr);
                      }
                    }

                    const pageLink = `https://m.me/${page.id}`;
                    if (!replyMessage) {
                      const pool =
                        page.replyTemplates && page.replyTemplates.length > 0
                          ? page.replyTemplates
                          : [`សួស្ដី {name}! 😊 អរគុណសម្រាប់ការចាប់អារម្មណ៍លើគ្រីមជប៉ុន The Magic 🇯🇵។ ខ្ញុំបានផ្ញើតម្លៃប្រូម៉ូសិនពិសេសជូនបងក្នុង Inbox រួចហើយណា៎ 💬👉 ${pageLink}`];
                      const replyTextTemplate = pool[Math.floor(Math.random() * pool.length)];
                      replyMessage = replyTextTemplate
                        .replace(/{name}/g, userTag)
                        .replace(/{pageName}/g, page.name || "គ្រីមជប៉ុន The Magic")
                        .replace(/{pageLink}/g, pageLink)
                        .replace(/https?:\/\/m\.me\/page\b/gi, pageLink);
                    }

                    const replyRes = await replyToComment({
                      pageAccessToken: page.accessToken,
                      commentId: commentId,
                      message: replyMessage,
                    });
                    const publicReplyOk = Boolean(replyRes?.id);
                    if (publicReplyOk) {
                      repliesSent++;
                      replyMessageUsed = replyMessage;
                    }

                    // Send Private Reply (DM into Customer Messenger) independently of public reply outcome
                    if (page.autoDm) {
                      try {
                        const displayName =
                          senderName && senderName !== "Customer" && senderName !== "អតិថិជន" && senderName !== "អតិថិជន Facebook"
                            ? senderName
                            : "បង";
                        const dmTextTemplate =
                          page.dmTemplate ||
                          `សួស្ដីបង {name}! 🌸 អរគុណដែលបានចាប់អារម្មណ៍លើ【The Magic】គ្រីមម៉ាស្សាសន្លាក់ សរសៃ និងសាច់ដុំ រូបមន្តជប៉ុន 🇯🇵✨\n\n🎁 ប្រូម៉ូសិនពិសេសថ្ងៃនេះ៖\n• ១ ប្រអប់ = $20\n• ទិញ ២ ថែម ១ = $40 (បាន ៣ ប្រអប់)\n• ទិញ ៤ ថែម ២ = $75 (បាន ៦ ប្រអប់)\n\n🚚 ដឹកជញ្ជូនរហ័សទូទាំងប្រទេស! តើបងចង់បានកញ្ចប់មួយណាដែរចាស៎? 💬`;
                        const dmMessage = dmTextTemplate
                          .replace(/{name}/g, displayName)
                          .replace(/{pageName}/g, page.name || "គ្រីមជប៉ុន The Magic")
                          .replace(/{pageLink}/g, pageLink)
                          .replace(/https?:\/\/m\.me\/page\b/gi, pageLink);
                        const dmRes = await sendPrivateReply({
                          pageAccessToken: page.accessToken,
                          commentId: commentId,
                          message: dmMessage,
                        });
                        if (dmRes?.message_id || dmRes?.recipient_id) {
                          dmSentCount++;
                          dmSentThisComment = true;
                        } else {
                          dmFailedCount++;
                          dmSentThisComment = false;
                          dmErrorThisComment = dmRes?.error?.message || "Private reply failed";
                          console.error(`Scanner Private Reply API error on ${page.name}:`, dmRes?.error || dmRes);
                        }
                      } catch (dmErr) {
                        dmFailedCount++;
                        dmSentThisComment = false;
                        dmErrorThisComment = String(dmErr);
                        console.error(`Scanner Private Reply error on ${page.name}:`, dmErr);
                      }
                    }

                    if (publicReplyOk || dmSentThisComment) {
                      repliedCommentIds.add(commentId);

                      // Save to Supabase comments
                      try {
                        await supabase.from("comments").upsert({
                          id: commentId,
                          post_id: post.id,
                          fb_user_id: senderId || null,
                          sender_name: senderName,
                          message: messageText,
                          reply_message: replyMessageUsed || replyMessage,
                          created_time: c.created_time,
                          permalink: post.permalink_url,
                        });
                      } catch {}
                    }
                  }

                  allActivities.push({
                    commentId,
                    postId: post.id,
                    pageId: page.id,
                    pageName: page.name,
                    senderName,
                    senderId,
                    message: messageText,
                    createdTime: c.created_time,
                    hasReplied: hasPageReply || repliedCommentIds.has(commentId),
                    replyText: pageReplyObj?.message || replyMessageUsed || (repliedCommentIds.has(commentId) ? "បានឆ្លើយតបដោយ Bot" : undefined),
                    dmSent: dmSentThisComment,
                    dmError: dmErrorThisComment,
                    permalink: post.permalink_url,
                  });
                }
              }
            }
          } catch (pageErr) {
            console.error(`Error scanning page ${page.name} (${page.id}):`, pageErr);
          }
        })
      );
    }

    allActivities.sort(
      (a, b) =>
        new Date(b.createdTime || 0).getTime() -
        new Date(a.createdTime || 0).getTime()
    );

    return NextResponse.json({
      status: tokenErrorPages > 0 && tokenErrorPages >= activePagesToScan.length ? "TOKEN_ERROR" : "SUCCESS",
      scannedPages: pagesToScan.length,
      activePages: activePagesToScan.length,
      totalComments,
      repliesSent,
      dmSent: dmSentCount,
      dmFailed: dmFailedCount,
      tokenErrors: tokenErrorPages > 0 ? { count: tokenErrorPages, sampleError: tokenErrorSample || null } : null,
      activities: allActivities.slice(0, 30),
      lastScanned: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Auto-scanner error:", error);
    return NextResponse.json({ status: "ERROR", error: "Auto scanner failed" }, { status: 500 });
  }
}
