import { NextRequest, NextResponse } from "next/server";
import { database as supabase } from "@/lib/server-database";

export interface AdCampaign {
  id: string;
  name: string;
  pageName: string;
  adAccountId: string;
  adAccountName: string;
  status: "ACTIVE" | "PAUSED" | "ARCHIVED";
  objective: string;
  dailyBudget: number;
  spend: number;
  messages: number;
  cpr: number; // Cost Per Result (cost per message)
  impressions: number;
  clicks: number;
  ctr: number;
}

export interface AdAccountInfo {
  id: string;
  name: string;
  ownerName: string;
  status: "ACTIVE" | "PAUSED";
  currency: string;
  totalSpend: number;
  totalMessages: number;
  averageCpr: number;
  balance: number;
}

export interface AdsSummary {
  selectedAccountId: string;
  accounts: AdAccountInfo[];
  currency: string;
  datePreset: string;
  totalSpend: number;
  totalMessages: number;
  averageCpr: number;
  totalImpressions: number;
  totalClicks: number;
  averageCtr: number;
  accountBalance: number;
  campaigns: AdCampaign[];
  isDemo: boolean;
  statusMessage?: string;
}

// Fallback Demo Ad Accounts
const SAM_MOTO_ACCOUNTS: AdAccountInfo[] = [
  {
    id: "act_demo_01",
    name: "គណនីផ្សព្វផ្សាយទី ១ (Demo Account 1)",
    ownerName: "Business Manager",
    status: "ACTIVE",
    currency: "USD",
    totalSpend: 45.0,
    totalMessages: 90,
    averageCpr: 0.50,
    balance: 200.0,
  },
  {
    id: "act_demo_02",
    name: "គណនីផ្សព្វផ្សាយទី ២ (Demo Account 2)",
    ownerName: "Business Manager",
    status: "ACTIVE",
    currency: "USD",
    totalSpend: 30.0,
    totalMessages: 60,
    averageCpr: 0.50,
    balance: 150.0,
  },
];

const DEFAULT_CAMPAIGNS: AdCampaign[] = [
  {
    id: "cmp_demo_101",
    name: "[Video Campaign] ប្រូម៉ូសិនផលិតផលថ្មី",
    pageName: "Page Demo 1",
    adAccountId: "act_demo_01",
    adAccountName: "គណនីផ្សព្វផ្សាយទី ១",
    status: "ACTIVE",
    objective: "MESSAGES",
    dailyBudget: 15.0,
    spend: 25.0,
    messages: 50,
    cpr: 0.50,
    impressions: 12000,
    clicks: 750,
    ctr: 6.25,
  },
];

function mapDatePreset(preset: string): string {
  if (preset === "today") return "today";
  if (preset === "yesterday") return "yesterday";
  if (preset === "last_7d") return "last_7d";
  if (preset === "this_month") return "this_month";
  return "maximum";
}

function extractMessagesCount(actions?: Array<{ action_type: string; value: string }>): number {
  if (!Array.isArray(actions)) return 0;
  const msgTypes = [
    "onsite_conversion.messaging_conversation_started_7d",
    "onsite_conversion.total_messaging_connection",
    "onsite_conversion.messaging_first_reply",
    "onsite_conversion.lead_grouped",
    "lead",
  ];
  for (const t of msgTypes) {
    const found = actions.find((a) => a.action_type === t);
    if (found && Number(found.value) > 0) {
      return Number(found.value);
    }
  }
  return 0;
}

async function getAdsAccessToken(customToken?: string): Promise<string> {
  if (customToken && customToken.startsWith("EAA")) return customToken;
  if (process.env.FB_USER_ACCESS_TOKEN) return process.env.FB_USER_ACCESS_TOKEN;

  try {
    const { data: cfg } = await supabase
      .from("bot_settings")
      .select("dm_template")
      .eq("id", "vst_ads_config")
      .maybeSingle();
    if (cfg?.dm_template) {
      const parsed = JSON.parse(cfg.dm_template);
      if (parsed.accessToken && parsed.accessToken.startsWith("EAA")) {
        return parsed.accessToken;
      }
    }
  } catch {}

  try {
    const { data: mem } = await supabase
      .from("bot_settings")
      .select("dm_template")
      .eq("id", "vst_members")
      .maybeSingle();
    if (mem?.dm_template) {
      const members = JSON.parse(mem.dm_template);
      if (Array.isArray(members)) {
        for (const m of members) {
          if (m.userAccessToken && m.userAccessToken.startsWith("EAA")) {
            return m.userAccessToken;
          }
        }
      }
    }
  } catch {}

  return process.env.FB_PAGE_ACCESS_TOKEN || "";
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const datePreset = searchParams.get("datePreset") || "this_month";
    const selectedAccountId = searchParams.get("accountId") || "all";

    let statusOverrides: Record<string, "ACTIVE" | "PAUSED"> = {};
    let customAccountConfig: {
      account1Id?: string;
      account2Id?: string;
      accessToken?: string;
      currency?: string;
    } = {};

    try {
      const { data } = await supabase
        .from("bot_settings")
        .select("id, dm_template")
        .in("id", ["vst_ads_campaign_status", "vst_ads_config"]);

      if (Array.isArray(data)) {
        data.forEach((row: any) => {
          if (row.id === "vst_ads_campaign_status" && row.dm_template) {
            try {
              statusOverrides = JSON.parse(row.dm_template);
            } catch {}
          }
          if (row.id === "vst_ads_config" && row.dm_template) {
            try {
              customAccountConfig = JSON.parse(row.dm_template);
            } catch {}
          }
        });
      }
    } catch (e) {
      console.warn("Could not load ads settings:", e);
    }

    const token = await getAdsAccessToken(customAccountConfig.accessToken);
    const fbPreset = mapDatePreset(datePreset);

    // Fetch LIVE Ad Accounts & Campaigns from Meta Graph API if token is available
    if (token) {
      try {
        const fields = `id,name,account_id,account_status,currency,amount_spent,balance,business_name,campaigns.limit(50){id,name,status,effective_status,objective,daily_budget,lifetime_budget,insights.date_preset(${fbPreset}){spend,impressions,clicks,ctr,actions}}`;
        const fbRes = await fetch(
          `https://graph.facebook.com/v22.0/me/adaccounts?fields=${encodeURIComponent(fields)}&limit=50&access_token=${encodeURIComponent(token)}`,
          { cache: "no-store" }
        );
        const fbData = await fbRes.json();

        if (Array.isArray(fbData?.data) && fbData.data.length > 0) {
          const liveAccounts: AdAccountInfo[] = [];
          const liveCampaigns: AdCampaign[] = [];

          for (const rawAcc of fbData.data) {
            const accId = rawAcc.id;
            const accName = rawAcc.name || `Ad Account ${rawAcc.account_id}`;
            const accStatus: "ACTIVE" | "PAUSED" = rawAcc.account_status === 1 ? "ACTIVE" : "PAUSED";
            const rawCampaigns = Array.isArray(rawAcc.campaigns?.data) ? rawAcc.campaigns.data : [];

            let accSpend = 0;
            let accMessages = 0;

            for (const c of rawCampaigns) {
              const insight = c.insights?.data?.[0] || {};
              const spend = parseFloat(insight.spend || "0");
              const impressions = parseInt(insight.impressions || "0", 10);
              const clicks = parseInt(insight.clicks || "0", 10);
              const ctr = parseFloat(insight.ctr || "0");
              const messages = extractMessagesCount(insight.actions);
              const cpr = messages > 0 ? spend / messages : 0;
              const dailyBudget = c.daily_budget ? parseFloat(c.daily_budget) / 100 : (c.lifetime_budget ? parseFloat(c.lifetime_budget) / 100 : 0);

              accSpend += spend;
              accMessages += messages;

              const rawStatus: string = statusOverrides[c.id] || c.status || "PAUSED";
              const campStatus: "ACTIVE" | "PAUSED" | "ARCHIVED" =
                rawStatus === "ACTIVE" ? "ACTIVE" : rawStatus === "ARCHIVED" ? "ARCHIVED" : "PAUSED";

              liveCampaigns.push({
                id: c.id,
                name: c.name || `Campaign ${c.id}`,
                pageName: accName,
                adAccountId: accId,
                adAccountName: accName,
                status: campStatus,
                objective: c.objective || "MESSAGES",
                dailyBudget: parseFloat(dailyBudget.toFixed(2)),
                spend: parseFloat(spend.toFixed(2)),
                messages,
                cpr: parseFloat(cpr.toFixed(2)),
                impressions,
                clicks,
                ctr: parseFloat(ctr.toFixed(2)),
              });
            }

            liveAccounts.push({
              id: accId,
              name: accName,
              ownerName: rawAcc.business_name || "Meta Business",
              status: accStatus,
              currency: rawAcc.currency || "USD",
              totalSpend: parseFloat(accSpend.toFixed(2)),
              totalMessages: accMessages,
              averageCpr: accMessages > 0 ? parseFloat((accSpend / accMessages).toFixed(2)) : 0,
              balance: rawAcc.balance ? parseFloat(rawAcc.balance) / 100 : 0,
            });
          }

          let filteredCampaigns = liveCampaigns;
          if (selectedAccountId !== "all") {
            filteredCampaigns = liveCampaigns.filter((c) => c.adAccountId === selectedAccountId);
          }

          const totalSpend = filteredCampaigns.reduce((acc, c) => acc + c.spend, 0);
          const totalMessages = filteredCampaigns.reduce((acc, c) => acc + c.messages, 0);
          const totalImpressions = filteredCampaigns.reduce((acc, c) => acc + c.impressions, 0);
          const totalClicks = filteredCampaigns.reduce((acc, c) => acc + c.clicks, 0);
          const averageCpr = totalMessages > 0 ? totalSpend / totalMessages : 0;
          const averageCtr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;
          const totalBalance = liveAccounts.reduce((acc, a) => acc + a.balance, 0);

          return NextResponse.json({
            selectedAccountId,
            accounts: liveAccounts,
            currency: customAccountConfig.currency || liveAccounts[0]?.currency || "USD",
            datePreset,
            totalSpend: parseFloat(totalSpend.toFixed(2)),
            totalMessages,
            averageCpr: parseFloat(averageCpr.toFixed(2)),
            totalImpressions,
            totalClicks,
            averageCtr: parseFloat(averageCtr.toFixed(2)),
            accountBalance: parseFloat(totalBalance.toFixed(2)),
            campaigns: filteredCampaigns,
            isDemo: false,
            statusMessage: `ភ្ជាប់ផ្ទាល់ជាមួយ Meta Marketing API (${liveAccounts.length} Ad Accounts, ${liveCampaigns.length} Campaigns)`,
          });
        }
      } catch (liveErr) {
        console.error("Live Meta Ads Manager fetch error:", liveErr);
      }
    }

    // Fallback to demo data if no live token or API unreachable
    const allCampaigns: AdCampaign[] = DEFAULT_CAMPAIGNS.map((c) => ({
      ...c,
      status: statusOverrides[c.id] || c.status,
    }));

    let filteredCampaigns = allCampaigns;
    if (selectedAccountId !== "all") {
      filteredCampaigns = allCampaigns.filter((c) => c.adAccountId === selectedAccountId);
    }

    const totalSpend = filteredCampaigns.reduce((acc, c) => acc + c.spend, 0);
    const totalMessages = filteredCampaigns.reduce((acc, c) => acc + c.messages, 0);
    const totalImpressions = filteredCampaigns.reduce((acc, c) => acc + c.impressions, 0);
    const totalClicks = filteredCampaigns.reduce((acc, c) => acc + c.clicks, 0);
    const averageCpr = totalMessages > 0 ? totalSpend / totalMessages : 0;
    const averageCtr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;

    return NextResponse.json({
      selectedAccountId,
      accounts: SAM_MOTO_ACCOUNTS,
      currency: customAccountConfig.currency || "USD",
      datePreset,
      totalSpend: parseFloat(totalSpend.toFixed(2)),
      totalMessages,
      averageCpr: parseFloat(averageCpr.toFixed(2)),
      totalImpressions,
      totalClicks,
      averageCtr: parseFloat(averageCtr.toFixed(2)),
      accountBalance: 0,
      campaigns: filteredCampaigns,
      isDemo: true,
      statusMessage: "គណនីផ្សព្វផ្សាយ Demo",
    });
  } catch (error) {
    console.error("Error in ads-manager GET:", error);
    return NextResponse.json({ error: "Failed to fetch ads manager data" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      action,
      campaignId,
      newStatus,
      account1Id,
      account2Id,
      accessToken,
      currency,
      adAccountId,
      name,
      objective,
      dailyBudget,
      status,
    } = body;

    const token = await getAdsAccessToken(accessToken);

    // Action 1: Toggle Campaign Status (ACTIVE <-> PAUSED) on Meta Graph API
    if (action === "toggle_campaign" && campaignId && newStatus) {
      let statusMap: Record<string, string> = {};
      try {
        const { data } = await supabase
          .from("bot_settings")
          .select("dm_template")
          .eq("id", "vst_ads_campaign_status")
          .maybeSingle();

        if (data?.dm_template) {
          statusMap = JSON.parse(data.dm_template);
        }
      } catch {}

      statusMap[campaignId] = newStatus;

      await supabase.from("bot_settings").upsert(
        {
          id: "vst_ads_campaign_status",
          dm_template: JSON.stringify(statusMap),
          is_active: true,
        },
        { onConflict: "id" }
      );

      let fbUpdated = false;
      if (token && !campaignId.startsWith("cmp_demo_")) {
        try {
          const fbRes = await fetch(`https://graph.facebook.com/v22.0/${campaignId}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              status: newStatus,
              access_token: token,
            }),
          });
          const fbData = await fbRes.json();
          fbUpdated = Boolean(fbData?.success);
        } catch (e) {
          console.warn("Live Meta API toggle attempt:", e);
        }
      }

      return NextResponse.json({
        success: true,
        campaignId,
        newStatus,
        fbUpdated,
        message: `បានកែសម្រួលស្ថានភាព Campaign ទៅ ${newStatus === "ACTIVE" ? "បើកដំណើរការ (Active)" : "ផ្អាក (Paused)"} ជោគជ័យ!`,
      });
    }

    // Action 2: Create a New Ad Campaign on Meta Graph API
    if (action === "create_campaign") {
      if (!token) {
        return NextResponse.json({ error: "Missing Meta Ads Access Token" }, { status: 400 });
      }
      const targetAccount = (adAccountId || account1Id || "").trim();
      if (!targetAccount) {
        return NextResponse.json({ error: "Missing adAccountId (e.g. act_123456)" }, { status: 400 });
      }
      const actPrefix = targetAccount.startsWith("act_") ? targetAccount : `act_${targetAccount}`;
      const payload: Record<string, any> = {
        name: (name || `VST Campaign ${new Date().toLocaleDateString()}`).trim(),
        objective: objective || "OUTCOME_ENGAGEMENT",
        status: status || "PAUSED",
        special_ad_categories: [],
        access_token: token,
      };
      if (dailyBudget && Number(dailyBudget) > 0) {
        payload.daily_budget = Math.round(Number(dailyBudget) * 100);
      } else {
        payload.is_adset_budget_sharing_enabled = false;
      }

      const fbRes = await fetch(`https://graph.facebook.com/v22.0/${actPrefix}/campaigns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const fbData = await fbRes.json();
      if (!fbRes.ok || !fbData?.id) {
        return NextResponse.json(
          { error: fbData?.error?.message || "Failed to create campaign on Meta Graph API", details: fbData },
          { status: 400 }
        );
      }
      return NextResponse.json({
        success: true,
        campaignId: fbData.id,
        message: `បានបង្កើតយុទ្ធនាការពាណិជ្ជកម្ម (Campaign ID: ${fbData.id}) ជោគជ័យ!`,
      });
    }

    // Action 3: Save Ad Accounts Configuration
    if (action === "save_config") {
      const payload = {
        account1Id: (account1Id || "").trim(),
        account2Id: (account2Id || "").trim(),
        accessToken: (accessToken || token || "").trim(),
        currency: currency || "USD",
        ownerName: "Business Manager",
        updatedAt: new Date().toISOString(),
      };

      await supabase.from("bot_settings").upsert(
        {
          id: "vst_ads_config",
          dm_template: JSON.stringify(payload),
          is_active: true,
        },
        { onConflict: "id" }
      );

      return NextResponse.json({
        success: true,
        message: "បានរក្សាទុកការកំណត់ Ad Accounts ជោគជ័យ!",
        config: payload,
      });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (error: any) {
    console.error("Error in ads-manager POST:", error);
    return NextResponse.json(
      { error: error.message || "Failed to process request" },
      { status: 500 }
    );
  }
}
