import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import bcrypt from "npm:bcryptjs@2.4.3";

const PROJECT_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json(405, { error: "POST required." });

  try {
    const token = req.headers.get("x-marketplace-admin-token") || "";
    if (!token || token.length > 512) return json(401, { error: "Marketplace admin access required." });

    const credentialsResponse = await fetch(
      PROJECT_URL + "/rest/v1/admin_credentials?select=token_hash&id=eq.1&limit=1",
      { headers: { apikey: SERVICE_KEY, authorization: "Bearer " + SERVICE_KEY, "Accept-Profile": "marketplace_private" } }
    );
    if (!credentialsResponse.ok) return json(503, { error: "Could not verify Marketplace admin access." });
    const credentials = await credentialsResponse.json();
    const expected = String(credentials?.[0]?.token_hash || "");
    if (!expected || !(await bcrypt.compare(token, expected))) {
      return json(401, { error: "Marketplace admin access required." });
    }

    const body = await req.json();
    const kind = body?.kind === "video" ? "video" : "image";
    const type = String(body?.type || "").toLowerCase();
    const size = Number(body?.size);
    const allowed = kind === "video"
      ? ["video/mp4", "video/webm", "video/quicktime"]
      : ["image/jpeg", "image/png", "image/webp"];
    const maxBytes = kind === "video" ? 25 * 1024 * 1024 : 5 * 1024 * 1024;
    if (!allowed.includes(type)) return json(400, { error: "This media file type is not supported." });
    if (!Number.isFinite(size) || size <= 0 || size > maxBytes) {
      return json(413, { error: kind === "video" ? "Each video must be 25 MB or smaller." : "Each photo must be 5 MB or smaller." });
    }

    const bucket = kind === "video" ? "marketplace-product-videos" : "marketplace-products";
    const ext: Record<string, string> = {
      "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
      "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov"
    };
    const path = "manual/" + crypto.randomUUID() + "." + ext[type];
    const signedResponse = await fetch(
      PROJECT_URL + "/storage/v1/object/upload/sign/" + bucket + "/" + path,
      {
        method: "POST",
        headers: { apikey: SERVICE_KEY, authorization: "Bearer " + SERVICE_KEY, "content-type": "application/json" },
        body: JSON.stringify({})
      }
    );
    const signed = await signedResponse.json().catch(() => ({}));
    if (!signedResponse.ok || !signed?.token) {
      return json(502, { error: "Could not prepare the secure upload. Please try again." });
    }

    return json(200, {
      upload_url: PROJECT_URL + "/storage/v1/object/upload/sign/" + bucket + "/" + path + "?token=" + encodeURIComponent(signed.token),
      public_url: PROJECT_URL + "/storage/v1/object/public/" + bucket + "/" + path,
      content_type: type
    });
  } catch (_) {
    return json(500, { error: "Marketplace media upload could not be prepared." });
  }
});
