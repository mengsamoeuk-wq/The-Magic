import { NextRequest, NextResponse } from "next/server";
import { database as supabase } from "@/lib/server-database";

const DEFAULT_REPLY_TEMPLATES = [
  "សួស្ដី {name}! 😊 អរគុណសម្រាប់ការចាប់អារម្មណ៍លើគ្រីមជប៉ុន The Magic 🇯🇵។ ខ្ញុំបានផ្ញើតម្លៃ និងប្រូម៉ូសិនពិសេសជូនបងក្នុង Inbox រួចហើយណា៎ 💬👉 {pageLink}",
  "ជម្រាបសួរ {name}! 🌸 ព័ត៌មានលម្អិត និងតម្លៃពិសេសគ្រីមជប៉ុន ដឹមេជិក ត្រូវបានផ្ញើចូលឆាតជូនបងហើយណា សូមបងចូលឆែក Inbox ផង 🥰👉 {pageLink}",
  "សួស្ដីបង {name}! ✨ ខ្ញុំបានទាក់ទងចូលឆាតជូនបងរួចរាល់ហើយណា៎ សម្រាប់គ្រីមម៉ាស្សាសន្លាក់ The Magic ជប៉ុន 💌👉 {pageLink}",
  "អរគុណបង {name} ដែលបានសួរនាំ! 🙏 តម្លៃប្រូម៉ូសិនថ្ងៃនេះ ខ្ញុំបានផ្ញើជូនក្នុងឆាតរួចហើយ បងអាចចុចត្រង់នេះដើម្បីឆាតផ្ទាល់បានភ្លាម 💬👉 {pageLink}",
  "សួស្ដី {name}! 🌿 គ្រីមជប៉ុន The Magic សម្រាប់ឈឺសន្លាក់ ឈឺចង្កេះ និងរោយកញ្ចឹងក — ខ្ញុំបានផ្ញើព័ត៌មានលម្អិតជូនបងក្នុង Inbox ហើយណា៎ 👉 {pageLink}",
];

const DEFAULT_DM_TEMPLATE = `សួស្ដីបង {name}! 🌸 អរគុណដែលបានចាប់អារម្មណ៍លើ【The Magic】គ្រីមម៉ាស្សាសន្លាក់ សរសៃ និងសាច់ដុំ រូបមន្តជប៉ុន 🇯🇵✨

🎁 ប្រូម៉ូសិនពិសេសថ្ងៃនេះ៖
• ១ ប្រអប់ = $20
• ទិញ ២ ថែម ១ = $40 (បាន ៣ ប្រអប់)
• ទិញ ៤ ថែម ២ = $75 (បាន ៦ ប្រអប់)

🚚 ដឹកជញ្ជូនរហ័សទូទាំងប្រទេស! តើបងចង់បានកញ្ចប់មួយណាដែរចាស៎? 💬`;

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const pageId = searchParams.get("pageId") || "default";

    const idsToFetch = Array.from(
      new Set([
        pageId,
        "default",
        "vst_keywords",
        "vst_ai_settings",
        "vst_reply_templates",
        "vst_auto_dm_settings",
      ])
    );

    const { data: rows } = await supabase
      .from("bot_settings")
      .select("*")
      .in("id", idsToFetch);

    const rowMap = new Map<string, any>();
    if (Array.isArray(rows)) {
      rows.forEach((r) => rowMap.set(r.id, r));
    }

    const parseJsonMap = (id: string): Record<string, any> => {
      const raw = rowMap.get(id)?.dm_template;
      if (!raw) return {};
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : {};
      } catch {
        return {};
      }
    };

    const keywordsMap = parseJsonMap("vst_keywords");
    const aiMap = parseJsonMap("vst_ai_settings");
    const templatesMap = parseJsonMap("vst_reply_templates");
    const autoDmMap = parseJsonMap("vst_auto_dm_settings");

    const pageRow = rowMap.get(pageId);
    const defaultRow = rowMap.get("default");

    const pageKeywords =
      typeof keywordsMap[pageId] === "string"
        ? keywordsMap[pageId]
        : typeof keywordsMap["default"] === "string"
        ? keywordsMap["default"]
        : "";

    const aiReplyEnabled =
      typeof aiMap[pageId] === "boolean"
        ? aiMap[pageId]
        : typeof aiMap["default"] === "boolean"
        ? aiMap["default"]
        : false;

    const autoDmEnabled =
      typeof autoDmMap[pageId] === "boolean"
        ? autoDmMap[pageId]
        : typeof autoDmMap["default"] === "boolean"
        ? autoDmMap["default"]
        : typeof pageRow?.auto_dm_enabled === "boolean"
        ? pageRow.auto_dm_enabled
        : typeof defaultRow?.auto_dm_enabled === "boolean"
        ? defaultRow.auto_dm_enabled
        : true;

    const savedTemplates =
      Array.isArray(templatesMap[pageId]) && templatesMap[pageId].length > 0
        ? templatesMap[pageId]
        : Array.isArray(templatesMap["default"]) && templatesMap["default"].length > 0
        ? templatesMap["default"]
        : Array.isArray(pageRow?.reply_templates) && pageRow.reply_templates.length > 0
        ? pageRow.reply_templates
        : Array.isArray(defaultRow?.reply_templates) && defaultRow.reply_templates.length > 0
        ? defaultRow.reply_templates
        : DEFAULT_REPLY_TEMPLATES;

    const rawDm =
      (pageRow?.dm_template && pageRow.dm_template !== "LOCKED_BY_ADMIN"
        ? pageRow.dm_template
        : "") ||
      (defaultRow?.dm_template && defaultRow.dm_template !== "LOCKED_BY_ADMIN"
        ? defaultRow.dm_template
        : "") ||
      DEFAULT_DM_TEMPLATE;

    return NextResponse.json({
      id: pageId,
      is_active: pageRow ? pageRow.is_active !== false : defaultRow ? defaultRow.is_active !== false : true,
      reply_templates: savedTemplates,
      auto_dm_enabled: autoDmEnabled,
      dm_template: rawDm,
      keywords: pageKeywords,
      ai_reply_enabled: aiReplyEnabled,
    });
  } catch (error) {
    console.error("Error fetching bot settings:", error);
    return NextResponse.json({ error: "Failed to fetch settings" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      pageId = "default",
      is_active,
      reply_templates,
      auto_dm_enabled,
      dm_template,
      keywords,
      ai_reply_enabled,
    } = body;

    const nowIso = new Date().toISOString();

    const saveJsonMapEntry = async (mapId: string, key: string, value: any) => {
      const { data: existing } = await supabase
        .from("bot_settings")
        .select("dm_template")
        .eq("id", mapId)
        .maybeSingle();

      let map: Record<string, any> = {};
      if (existing?.dm_template) {
        try {
          const parsed = JSON.parse(existing.dm_template);
          if (parsed && typeof parsed === "object") map = parsed;
        } catch {}
      }

      map[key] = value;

      const { error: mapErr } = await supabase.from("bot_settings").upsert(
        {
          id: mapId,
          is_active: true,
          dm_template: JSON.stringify(map),
          updated_at: nowIso,
        },
        { onConflict: "id" }
      );
      if (mapErr) throw mapErr;
    };

    // 1. Save keywords into vst_keywords map
    if (typeof keywords === "string") {
      await saveJsonMapEntry("vst_keywords", pageId, keywords.trim());
    }

    // 2. Save AI reply toggle into vst_ai_settings map
    if (typeof ai_reply_enabled === "boolean") {
      await saveJsonMapEntry("vst_ai_settings", pageId, ai_reply_enabled);
    }

    // 3. Save reply_templates into vst_reply_templates map (avoids schema mismatch on bot_settings)
    const cleanedTemplates = Array.isArray(reply_templates)
      ? reply_templates.filter((t: any) => typeof t === "string" && t.trim().length > 0)
      : undefined;
    if (cleanedTemplates) {
      await saveJsonMapEntry("vst_reply_templates", pageId, cleanedTemplates);
    }

    // 4. Save auto_dm_enabled into vst_auto_dm_settings map
    if (typeof auto_dm_enabled === "boolean") {
      await saveJsonMapEntry("vst_auto_dm_settings", pageId, auto_dm_enabled);
    }

    // 5. Save core row using only columns present in bot_settings schema (id, is_active, dm_template, updated_at)
    const { data, error } = await supabase
      .from("bot_settings")
      .upsert(
        {
          id: pageId,
          is_active: is_active ?? true,
          dm_template: typeof dm_template === "string" ? dm_template : "",
          updated_at: nowIso,
        },
        { onConflict: "id" }
      )
      .select()
      .single();

    if (error) {
      throw error;
    }

    return NextResponse.json({
      success: true,
      settings: {
        ...data,
        reply_templates: cleanedTemplates || DEFAULT_REPLY_TEMPLATES,
        auto_dm_enabled: typeof auto_dm_enabled === "boolean" ? auto_dm_enabled : true,
        keywords: typeof keywords === "string" ? keywords.trim() : "",
        ai_reply_enabled: typeof ai_reply_enabled === "boolean" ? ai_reply_enabled : false,
      },
    });
  } catch (error: any) {
    console.error("Error saving bot settings:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to save settings" },
      { status: 500 }
    );
  }
}
