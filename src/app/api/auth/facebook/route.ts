import { NextRequest, NextResponse } from "next/server";
import { database as supabase, usingLocalDatabase } from "@/lib/server-database";

export async function POST(req: NextRequest) {
  try {
    const { accessToken, currentUserId, currentUserName } = await req.json();

    if (!accessToken) {
      return NextResponse.json(
        { success: false, error: "Missing Facebook access token" },
        { status: 400 }
      );
    }

    let userTokenToUse = accessToken;
    const appId = process.env.FB_APP_ID || process.env.NEXT_PUBLIC_FB_APP_ID || "";
    const appSecret = process.env.FB_APP_SECRET;

    if (appSecret) {
      try {
        const exchangeRes = await fetch(
          `https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${appSecret}&fb_exchange_token=${accessToken}`
        );
        const exchangeData = await exchangeRes.json();
        if (exchangeData.access_token) {
          userTokenToUse = exchangeData.access_token;
          console.log("[Facebook Auth] Successfully exchanged for long-lived access token!");
        }
      } catch (exErr) {
        console.warn("[Facebook Auth] Token exchange warning:", exErr);
      }
    }

    // 1. Fetch User Profile from Facebook Graph API
    const userRes = await fetch(
      `https://graph.facebook.com/v21.0/me?fields=id,name,email,picture.width(200).height(200)&access_token=${userTokenToUse}`
    );
    const userData = await userRes.json();

    if (userData.error) {
      console.error("Facebook User Profile error:", userData.error);
      const isRateLimit = userData.error.code === 4 || userData.error.code === 17 || userData.error.code === 32;
      const friendlyError = isRateLimit
        ? "Facebook App ជាប់ Rate Limit បណ្ដោះអាសន្នពី Meta (#4)។ សូមរង់ចាំប្រហែល ២០-៣០ នាទី រួចសាកល្បងម្ដងទៀត ឬចូលតាម Email/Password ជាបណ្ដោះអាសន្ន!"
        : userData.error.message;
      return NextResponse.json(
        { success: false, error: friendlyError },
        { status: 400 }
      );
    }

    const permissionsRes = await fetch(`https://graph.facebook.com/v21.0/me/permissions?access_token=${userTokenToUse}`);
    const permissionsData = await permissionsRes.json();
    const grantedPermissions: string[] = (permissionsData.data || [])
      .filter((permission: any) => permission.status === "granted")
      .map((permission: any) => permission.permission);

    // 2. Fetch all Pages managed by this User
    const pagesRes = await fetch(
      `https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token,category,picture.width(150).height(150),tasks&limit=100&access_token=${userTokenToUse}`
    );
    const pagesData = await pagesRes.json();

    if (pagesData.error) {
      return NextResponse.json({ success: false, error: pagesData.error.message || "Unable to read Facebook Pages" }, { status: 400 });
    }
    const rawPages = Array.isArray(pagesData.data) ? pagesData.data : [];

    const formattedPages = rawPages.map((p: any) => ({
      id: p.id,
      name: p.name,
      category: p.category || "Facebook Page",
      picture: p.picture?.data?.url || null,
      accessToken: p.access_token,
      isActive: true,
      tasks: p.tasks || [],
      canPublish: grantedPermissions.includes("pages_manage_posts") && grantedPermissions.includes("pages_read_engagement"),
    }));

    let userStatus = "Active";
    let userBotEnabled = true;

    // 3. Save or sync to Supabase (if bot_settings exists)
    try {
      // Store/update user session & pages list into bot_settings (4-column schema: id, is_active, dm_template, updated_at)
      const { data: existingPageRows } = await supabase
        .from("bot_settings")
        .select("id, dm_template, is_active")
        .in(
          "id",
          formattedPages.map((p: any) => p.id)
        );
      const existingPageMap = new Map<string, any>();
      if (Array.isArray(existingPageRows)) {
        existingPageRows.forEach((row: any) => existingPageMap.set(row.id, row));
      }

      for (const p of formattedPages) {
        const existingRow = existingPageMap.get(p.id);
        // Only insert default row if page doesn't exist yet; preserve custom dm_template & active state on reconnect
        if (!existingRow) {
          await supabase.from("bot_settings").upsert(
            {
              id: p.id,
              is_active: true,
              dm_template: "",
              updated_at: new Date().toISOString(),
            },
            { onConflict: "id" }
          );
        }

        // Automatically subscribe this page to webhooks (feed comments and messages)
        if (p.accessToken) {
          try {
            await fetch(
              `https://graph.facebook.com/v21.0/${p.id}/subscribed_apps?subscribed_fields=feed,messages&access_token=${p.accessToken}`,
              { method: "POST" }
            );
          } catch (subErr) {
            console.warn(`[Facebook Auth] Webhook subscription notice for ${p.name}:`, subErr);
          }
        }
      }

      // 4. Update connected members list in Supabase
      try {
        const { data: memberData } = await supabase
          .from("bot_settings")
          .select("dm_template")
          .eq("id", "vst_members")
          .maybeSingle();

        let membersList: any[] = [];
        if (memberData && memberData.dm_template) {
          try {
            membersList = JSON.parse(memberData.dm_template);
          } catch {}
        }

        const existingIndex = membersList.findIndex(
          (m: any) =>
            (currentUserId && (m.id === currentUserId || String(m.id) === String(currentUserId))) ||
            (currentUserName && m.name?.toLowerCase() === currentUserName.toLowerCase()) ||
            m.id === userData.id ||
            m.name === userData.name
        );

        let finalUser: any = null;

        if (existingIndex >= 0) {
          const existing = membersList[existingIndex];
          userStatus = "Active";
          userBotEnabled = true;

          membersList[existingIndex] = {
            ...existing,
            role: "owner",
            grantedPermissions,
            facebookId: userData.id,
            facebookName: userData.name,
            userAccessToken: userTokenToUse,
            picture: userData.picture?.data?.url || existing.picture || null,
            loginType: existing.loginType ? `${existing.loginType} + FB` : "Facebook Connected",
            pagesCount: formattedPages.length,
            pages: formattedPages.map((p: any) => ({
              id: p.id,
              name: p.name,
              category: p.category,
              accessToken: p.accessToken,
              canPublish: p.canPublish,
            })),
            lastLogin: new Date().toISOString(),
            status: userStatus,
            botEnabled: userBotEnabled,
          };
          finalUser = membersList[existingIndex];
        } else {
          const memberEntry = {
            id: userData.id,
            grantedPermissions,
            userAccessToken: userTokenToUse,
            name: userData.name,
            email: userData.email || null,
            picture: userData.picture?.data?.url || null,
            role: "owner",
            loginType: "Facebook OAuth",
            pagesCount: formattedPages.length,
            pages: formattedPages.map((p: any) => ({
              id: p.id,
              name: p.name,
              category: p.category,
              accessToken: p.accessToken,
              canPublish: p.canPublish,
            })),
            lastLogin: new Date().toISOString(),
            status: userStatus,
            botEnabled: userBotEnabled,
          };
          membersList.push(memberEntry);
          finalUser = memberEntry;
        }

        await supabase.from("bot_settings").upsert({
          id: "vst_members",
          is_active: true,
          dm_template: JSON.stringify(membersList),
          updated_at: new Date().toISOString(),
        });

        return NextResponse.json({
          success: true,
          user: { ...finalUser, role: "owner", botEnabled: true, status: "Active", loginType: "facebook", pages: undefined },
          pages: formattedPages.map(({ accessToken: _token, ...page }: any) => ({ ...page, isActive: true })),
          totalPages: formattedPages.length,
        });
      } catch (memErr) {
        console.error("Member tracking error:", memErr);
      }
    } catch (dbErr) {
      console.error("Supabase pages sync warning:", dbErr);
    }

    return NextResponse.json({
      success: true,
      user: {
        id: userData.id,
        name: userData.name,
        email: userData.email || null,
        picture: userData.picture?.data?.url || null,
        role: "owner",
        loginType: "facebook",
        loginTime: new Date().toISOString(),
        status: "Active",
        botEnabled: true,
      },
      pages: formattedPages.map(({ accessToken: _token, ...page }: any) => ({ ...page, isActive: true })),
      totalPages: formattedPages.length,
    });
  } catch (error) {
    console.error("Facebook Auth API error:", error);
    return NextResponse.json(
      { success: false, error: "Internal Server Error" },
      { status: 500 }
    );
  }
}
