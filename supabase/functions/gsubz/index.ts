
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

const GSUBZ_BASE = "https://api.gsubz.com";

const DATA_SERVICES = [
  "airtel_gifting",
  "airtel_sme",
  "etisalat_data",
  "glo_data",
  "glo_sme",
  "mtn_awoof",
  "mtn_gifting",
  "mtn_sme",
  "airtel_cg",
];

const AIRTIME_SERVICES = ["mtn", "airtel", "glo", "etisalat"];
const CABLE_SERVICES = ["dstv", "gotv", "startimes"];

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Content-Type": "application/json",
};

function hideSupplierBrand(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(/\bGSUBZ_API_KEY\b/gi, "service configuration")
      .replace(/api\.gsubz\.com/gi, "our service provider")
      .replace(/\bg\s*subz\b/gi, "our service provider");
  }
  if (Array.isArray(value)) return value.map(hideSupplierBrand);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, hideSupplierBrand(item)]));
  }
  return value;
}
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(hideSupplierBrand(data)), {
    status,
    headers: corsHeaders,
  });
}

function normalizeNetwork(value: unknown): string {
  const network = String(value || "").trim().toLowerCase();

  const networks: Record<string, string> = {
    mtn: "mtn",
    airtel: "airtel",
    glo: "glo",
    "9mobile": "etisalat",
    etisalat: "etisalat",
    t2: "etisalat",
  };

  return networks[network] || network;
}

serve(async (req) => {
  try {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }

    const url = new URL(req.url);

    // GET PLANS AND SERVICES
    if (req.method === "GET") {
      const action = url.searchParams.get("action") || "plans";

      // Read-only service availability check. GSubz's category endpoint lists
      // only active services; Get Plans can still return a disabled service's
      // cached catalogue.
      if (action === "service_status") {
        const service = String(url.searchParams.get("service") || "").trim().toLowerCase();
        if (!DATA_SERVICES.includes(service)) {
          return json({ success: false, error: "Invalid data service." }, 400);
        }

        try {
          const activeResponse = await fetch(GSUBZ_BASE + "/api/category/", {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(12000),
          });
          const categoryData = await activeResponse.json();
          const categories = Array.isArray(categoryData)
            ? categoryData
            : Array.isArray(categoryData?.data)
              ? categoryData.data
              : Array.isArray(categoryData?.categories)
                ? categoryData.categories
                : null;

          if (!activeResponse.ok || !categories) {
            return json({ success: false, error: "Service availability is temporarily unavailable." }, 502);
          }

          const activeServiceIDs = new Set<string>();
          for (const category of categories) {
            if (!Array.isArray(category?.services)) continue;
            for (const item of category.services) {
              const serviceID = String(item?.serviceID || "").trim().toLowerCase();
              if (serviceID) activeServiceIDs.add(serviceID);
            }
          }

          return json({
            success: true,
            service,
            available: activeServiceIDs.has(service),
          });
        } catch {
          return json({ success: false, error: "Service availability is temporarily unavailable." }, 502);
        }
      }

      if (action === "services") {
        return json({
          success: true,
          services: [
            { serviceID: "mtn_gifting", network: "MTN", type: "Gifting" },
            { serviceID: "mtn_sme", network: "MTN", type: "SME" },
            { serviceID: "mtn_awoof", network: "MTN", type: "Awoof" },
            { serviceID: "airtel_cg", network: "Airtel", type: "Corporate Gifting" },
            { serviceID: "airtel_gifting", network: "Airtel", type: "Gifting" },
            { serviceID: "airtel_sme", network: "Airtel", type: "SME" },
            { serviceID: "glo_data", network: "Glo", type: "Corporate Gifting" },
            { serviceID: "glo_sme", network: "Glo", type: "SME" },
            { serviceID: "etisalat_data", network: "9mobile", type: "Data" },
          ],
        });
      }

      const service =
        url.searchParams.get("service") ||
        url.searchParams.get("serviceID") ||
        "";

      if (!service) {
        return json({ success: false, error: "Missing service" }, 400);
      }

      const providerResponse = await fetch(
        `${GSUBZ_BASE}/api/plans/?service=${encodeURIComponent(service)}`,
        {
          method: "GET",
          headers: { Accept: "application/json" },
        },
      );

      const data = await providerResponse.json();

      const candidates = [
        data?.plans,
        data?.data?.plans,
        data?.data?.data?.plans,
        data?.result?.plans,
        data?.results?.plans,
        Array.isArray(data?.data) ? data.data : null,
        Array.isArray(data?.result) ? data.result : null,
        Array.isArray(data?.results) ? data.results : null,
        Array.isArray(data) ? data : null,
      ];

      const rawPlans =
        candidates.find((item) => Array.isArray(item)) ?? [];

      const plans = rawPlans
        .map((item: any) => {
          if (!item || typeof item !== "object") return null;

          const value =
            item.value ??
            item.variation_code ??
            item.variationCode ??
            item.code ??
            item.id ??
            item.plan;

          const displayName =
            item.displayName ??
            item.display_name ??
            item.name ??
            item.label ??
            item.title ??
            item.package_name ??
            item.packageName ??
            item.plan_name ??
            (value != null ? String(value) : "");

          const price =
            item.price ?? item.selling_price ?? item.sellingPrice ??
            item.retail_price ?? item.retailPrice ?? item.amount ??
            item.api_price ?? item.apiPrice ?? item.cost;
          const supplierCost =
            item.api_price ?? item.apiPrice ?? item.cost ??
            item.provider_price ?? item.providerPrice ??
            item.wholesale_price ?? item.wholesalePrice ??
            item.price ?? item.amount ?? price;
          if (value == null || String(value).trim() === "" || !displayName || price == null) return null;
          const supplierAmount = Number(supplierCost);
          const retailAmount = Number(price);
          const sparklePrice = DATA_SERVICES.includes(service) &&
            Number.isFinite(supplierAmount) && Number.isFinite(retailAmount) &&
            supplierAmount > 0 && retailAmount >= supplierAmount
              ? Math.ceil(supplierAmount + (retailAmount - supplierAmount) * 0.8 - 1e-8)
              : null;
          return {
            ...item, value: String(value), variation_code: String(value),
            displayName: String(displayName), price, api_price: supplierCost,
            sparkle_price: sparklePrice,
          };
        })
        .filter((item: any) => item !== null);

      const isDataService = DATA_SERVICES.includes(service);
      const responsePlans = isDataService
        ? plans.filter((item: any) => Number.isSafeInteger(item.sparkle_price) && item.sparkle_price > 0)
            .map((item: any) => ({ value: item.value, variation_code: item.variation_code, displayName: item.displayName, price: item.sparkle_price, sparkle_price: item.sparkle_price }))
        : plans;
      return json({
        success: providerResponse.ok, service,
        ...(isDataService ? {} : { data }),
        plans: responsePlans,
        PlanName: CABLE_SERVICES.includes(service) ? "variation_code" : data?.PlanName ?? "plan",
      }, providerResponse.status);
    }

    // POST REQUESTS
    if (req.method === "POST") {
      const apiKey = Deno.env.get("GSUBZ_API_KEY");

      if (!apiKey) {
        return json(
          { success: false, error: "Supplier connection is not configured." },
          500,
        );
      }

      let body: Record<string, unknown>;

      try {
        body = await req.json();
      } catch {
        return json(
          { success: false, error: "Invalid JSON request body" },
          400,
        );
      }

      const action = String(body.action || "").toLowerCase();

      // Browser proxy is limited to cable subscriber verification. Purchases
      // must use Sparkle's authenticated wallet-reservation endpoints.
      if (body.path !== undefined) {
        const requestedPath = String(body.path || "").split("?")[0].replace(/[/]+$/, "");
        const requestedMethod = String(body.method || "POST").toUpperCase();
        const requestData = body.data && typeof body.data === "object" ? body.data as Record<string, unknown> : {};
        if (requestedPath !== "/api/verify-customer" || requestedMethod !== "POST") {
          return json({ success: false, error: "Direct provider requests are disabled. Use Sparkle's secure purchase flow." }, 403);
        }
        const verifyService = String(requestData.serviceID || requestData.service || "").trim().toLowerCase();
        const billersCode = String(requestData.billersCode || requestData.customerID || "").trim();
        const verifyType = String(requestData.type || "").trim().toLowerCase();
        if (!CABLE_SERVICES.includes(verifyService) || billersCode.length < 5 || billersCode.length > 40) {
          return json({ success: false, error: "Enter a valid cable provider and subscriber number." }, 400);
        }
        const form = new FormData();
        form.append("api", apiKey); form.append("serviceID", verifyService); form.append("billersCode", billersCode);
        if (verifyType) form.append("type", verifyType);
        try {
          const providerResponse = await fetch(`${GSUBZ_BASE}/api/verify-customer/`, {
            method: "POST", headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
            body: form, signal: AbortSignal.timeout(20000),
          });
          const raw = await providerResponse.text();
          let providerData: any;
          try { providerData = JSON.parse(raw); } catch { providerData = { success: false, error: "Invalid provider response." }; }
          return json(providerData, providerResponse.status);
        } catch {
          return json({ success: false, error: "Subscriber verification is temporarily unavailable." }, 502);
        }
      }

      const requestedServiceID = String(body.serviceID || body.service || "").trim().toLowerCase();
      if (action === "balance" || action === "recharge_pins" || action === "recharge-pins" ||
          AIRTIME_SERVICES.includes(normalizeNetwork(requestedServiceID)) || DATA_SERVICES.includes(requestedServiceID)) {
        return json({ success: false, error: "Direct provider purchases are disabled. Use Sparkle's secure purchase flow." }, 403);
      }

      // BALANCE
      if (action === "balance") {
        const form = new FormData();
        form.append("api", apiKey);

        const providerResponse = await fetch(
          `${GSUBZ_BASE}/api/balance/`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
          },
        );

        const data = await providerResponse.json();

        return json(
          { success: providerResponse.ok, data },
          providerResponse.status,
        );
      }

      // RECHARGE PIN PRINTING
      if (
        action === "recharge_pins" ||
        action === "recharge-pins"
      ) {
        const network = String(
          body.network || body.provider || "",
        ).trim().toLowerCase();

        const allowedNetworks = [
          "mtn",
          "airtel",
          "glo",
          "9mobile",
        ];

        const value = Number(
          body.value ?? body.denomination ?? body.amount,
        );

        const number = Number(
          body.number ?? body.quantity,
        );

        if (!allowedNetworks.includes(network)) {
          return json(
            {
              success: false,
              error: "Invalid recharge PIN network",
              message: "Choose MTN, Airtel, Glo, or 9mobile.",
            },
            400,
          );
        }

        if (![100, 200, 400, 500].includes(value)) {
          return json(
            {
              success: false,
              error: "Invalid recharge PIN denomination",
              message: "Choose ₦100, ₦200, ₦400, or ₦500.",
            },
            400,
          );
        }

        if (!Number.isSafeInteger(number) || number < 1) {
          return json(
            {
              success: false,
              error: "Invalid recharge PIN quantity",
              message: "Quantity must be a positive whole number.",
            },
            400,
          );
        }

        if (value < 500 && number < 10) {
          return json(
            {
              success: false,
              error: "Minimum quantity is 10",
              message:
                "You must order at least 10 PINs for denominations below ₦500.",
              minimumQuantity: 10,
              denomination: value,
            },
            400,
          );
        }

        const form = new FormData();
        form.append("network", network);
        form.append("value", String(value));
        form.append("number", String(number));

        let providerResponse: Response;
        let providerData: any;

        try {
          providerResponse = await fetch(
            `${GSUBZ_BASE}/api/generate/`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${apiKey}`,
                Accept: "application/json",
              },
              body: form,
              signal: AbortSignal.timeout(60000),
            },
          );

          providerData = await providerResponse.json();
        } catch {
          return json(
            {
              success: false,
              error: "Recharge PIN provider unavailable",
              message:
                "The service provider did not return a usable response. Check the order status before retrying to avoid duplicate purchases.",
            },
            502,
          );
        }

        const providerSucceeded =
          providerResponse.ok &&
          String(providerData?.status || "").toLowerCase() ===
            "success";

        return json(
          {
            success: providerSucceeded,
            type: "recharge_pins",
            network,
            value,
            number,
            data: providerData,
            ...(providerSucceeded
              ? {}
              : {
                  error:
                    "Recharge PIN order was not confirmed successful",
                }),
          },
          providerResponse.ok ? 200 : providerResponse.status,
        );
      }

      // ACCEPT EXISTING SPARKLE FIELD NAMES
      let serviceID = String(
        body.serviceID || body.service || "",
      ).trim();

      const network = normalizeNetwork(
        body.network ||
          body.provider ||
          body.operator ||
          serviceID,
      );

      if (
        !serviceID ||
        !AIRTIME_SERVICES.includes(serviceID)
      ) {
        if (AIRTIME_SERVICES.includes(network)) {
          serviceID = network;
        }
      }

      const phone = String(
        body.phone ||
          body.phoneNumber ||
          body.mobile ||
          "",
      ).trim();

      const amount = String(
        body.amount || body.price || "",
      ).trim();

      const plan = String(
        body.plan ||
          body.planValue ||
          body.value ||
          body.variation_code ||
          "",
      ).trim();

      const requestID = String(
        body.requestID ||
          body.requestId ||
          body.reference ||
          "",
      ).trim();

      // AIRTIME — EXISTING LOGIC PRESERVED
      if (AIRTIME_SERVICES.includes(serviceID)) {
        if (!phone || !amount) {
          return json(
            {
              success: false,
              error: "Missing airtime fields",
              message: "Airtime requires phone and amount.",
            },
            400,
          );
        }

        const numericAmount = Number(amount);

        if (
          !Number.isFinite(numericAmount) ||
          numericAmount < 100
        ) {
          return json(
            {
              success: false,
              error: "Invalid airtime amount",
              message: "Airtime amount must be at least ₦100.",
            },
            400,
          );
        }

        const form = new FormData();
        form.append("serviceID", serviceID);
        form.append("api", apiKey);
        form.append("amount", amount);
        form.append("phone", phone);

        if (requestID) {
          form.append("requestID", requestID);
        }

        const providerResponse = await fetch(
          `${GSUBZ_BASE}/api/pay/`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
          },
        );

        const data = await providerResponse.json();

        return json(
          {
            success: providerResponse.ok,
            type: "airtime",
            serviceID,
            data,
          },
          providerResponse.status,
        );
      }

      // DATA — TRANSACTION PIN REQUIRED
      if (DATA_SERVICES.includes(serviceID)) {
        if (!phone || !plan) {
          return json(
            {
              success: false,
              error: "Missing data fields",
              message: "Data requires phone and plan.",
            },
            400,
          );
        }

        const pin = String(body.pin || "").trim();

        if (!/^\d{4}$/.test(pin)) {
          return json(
            {
              success: false,
              error: "Enter your 4-digit transaction PIN.",
            },
            400,
          );
        }

        const supabaseUrl = Deno.env.get("SUPABASE_URL");
        const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
        const authorization = req.headers.get("Authorization");

        if (!supabaseUrl || !anonKey || !authorization) {
          return json(
            {
              success: false,
              error: "Could not verify your transaction PIN.",
            },
            401,
          );
        }

        let pinResponse: Response;

        try {
          pinResponse = await fetch(
            `${supabaseUrl}/functions/v1/sparkle-transaction-pin`,
            {
              method: "POST",
              headers: {
                Authorization: authorization,
                apikey: anonKey,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                action: "verify",
                pin,
              }),
              signal: AbortSignal.timeout(15000),
            },
          );
        } catch {
          return json(
            {
              success: false,
              error:
                "PIN verification unavailable. No data purchase was sent.",
            },
            502,
          );
        }

        let pinResult: any;

        try {
          pinResult = await pinResponse.json();
        } catch {
          return json(
            {
              success: false,
              error:
                "PIN verification failed. No data purchase was sent.",
            },
            502,
          );
        }

        if (!pinResponse.ok || pinResult?.success !== true) {
          return json(
            {
              success: false,
              error:
                pinResult?.error ||
                pinResult?.message ||
                "Incorrect PIN. No data purchase was sent.",
            },
            400,
          );
        }

        // PIN VERIFIED — SEND DATA ORDER TO GSUBZ
        const form = new FormData();
        form.append("serviceID", serviceID);
        form.append("plan", plan);
        form.append("api", apiKey);
        form.append("amount", "");
        form.append("phone", phone);

        if (requestID) {
          form.append("requestID", requestID);
        }

        const providerResponse = await fetch(
          `${GSUBZ_BASE}/api/pay/`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
          },
        );

        const data = await providerResponse.json();

        return json(
          {
            success: providerResponse.ok,
            type: "data",
            serviceID,
            data,
          },
          providerResponse.status,
        );
      }

      return json(
        {
          success: false,
          error: "Unsupported service",
          serviceID,
          network,
          supportedAirtime: AIRTIME_SERVICES,
          supportedData: DATA_SERVICES,
        },
        400,
      );
    }

    return json(
      { success: false, error: "Method not allowed" },
      405,
    );
  } catch (error) {
    return json(
      {
        success: false,
        error: "Internal server error",
        message:
          error instanceof Error
            ? error.message
            : "Unknown error",
      },
      500,
    );
  }
});
