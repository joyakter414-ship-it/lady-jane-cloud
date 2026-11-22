import type { AppEnv } from "./env";
import { kvGet } from "./db";

export interface GDriveConfig {
  enabled: boolean;
  webhookUrl?: string; // Direct Google Apps Script webhook (Zero-OAuth, lifetime permanent!)
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  folderId?: string;
  folderName?: string;
  account?: string;
}

const DEFAULT_WEBHOOK_URL =
  "https://script.google.com/macros/s/AKfycbzHwxe5e8HVCYdeSDCz1QJ0_8m9Kgq8KwzPRkwWtVZIbXy_YbAFvYoK4FPHhPlF1v2IhA/exec";
const DEFAULT_FOLDER_ID = "10a1BDnC6hfucCTgJrymgtu_mlGgcj4MS";
const DEFAULT_ACCOUNT = "joyakter414@gmail.com";

let cachedAccessToken: { token: string; expiresAt: number } | null = null;

export async function getGDriveConfig(env: AppEnv): Promise<GDriveConfig | null> {
  const cfg = await kvGet<GDriveConfig>(env, "gdrive_config").catch(() => null);
  if (cfg && cfg.enabled) {
    return {
      ...cfg,
      webhookUrl: cfg.webhookUrl || DEFAULT_WEBHOOK_URL,
    };
  }
  // Default fallback to permanent webhook
  return {
    enabled: true,
    webhookUrl: DEFAULT_WEBHOOK_URL,
    folderId: DEFAULT_FOLDER_ID,
    folderName: "Lady Jane WhatsApp Media",
    account: DEFAULT_ACCOUNT,
  };
}

export async function getGDriveAccessToken(env: AppEnv): Promise<string | null> {
  const cfg = await getGDriveConfig(env);
  if (!cfg || !cfg.clientId || !cfg.clientSecret || !cfg.refreshToken) return null;

  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now() + 60_000) {
    return cachedAccessToken.token;
  }

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: cfg.refreshToken,
      grant_type: "refresh_token",
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    console.error("GDrive OAuth token refresh failed:", res.status, errText);
    return null;
  }

  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) return null;

  cachedAccessToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
  };

  return data.access_token;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const len = bytes.byteLength;
  const chunkSize = 8192;
  for (let i = 0; i < len; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
    for (let j = 0; j < chunk.length; j++) {
      binary += String.fromCharCode(chunk[j]);
    }
  }
  return btoa(binary);
}

export async function uploadToGoogleDrive(
  env: AppEnv,
  filename: string,
  mime: string,
  buffer: ArrayBuffer | Uint8Array,
): Promise<{ id: string; viewUrl: string } | null> {
  const cfg = await getGDriveConfig(env);
  const webhookUrl = cfg?.webhookUrl || DEFAULT_WEBHOOK_URL;

  // 1. Direct Webhook Upload (Zero-OAuth, Lifetime Permanent!):
  if (webhookUrl) {
    try {
      const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      const b64 = bytesToBase64(bytes);

      const res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          filename,
          mimeType: mime,
          data: b64,
        }),
        redirect: "follow",
      });

      if (res.ok) {
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          id?: string;
          viewUrl?: string;
          error?: string;
        } | null;

        if (data && data.ok && data.id) {
          return {
            id: data.id,
            viewUrl: data.viewUrl || `https://lh3.googleusercontent.com/d/${data.id}`,
          };
        } else if (data?.error) {
          console.error("GDrive webhook script reported error:", data.error);
        }
      } else {
        console.error("GDrive webhook HTTP failed:", res.status, await res.text().catch(() => ""));
      }
    } catch (err) {
      console.error("GDrive webhook upload error:", err);
    }
  }

  // 2. Fallback to OAuth API if configured:
  const accessToken = await getGDriveAccessToken(env);
  if (!accessToken) return null;

  const boundary = "-------LadyJaneDriveBoundary314159";
  const delimiter = `\r\n--${boundary}\r\n`;
  const closeDelimiter = `\r\n--${boundary}--`;

  const metadata: any = {
    name: filename,
    mimeType: mime,
  };
  if (cfg?.folderId) {
    metadata.parents = [cfg.folderId];
  }

  const metaPart = `${delimiter}Content-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`;
  const mediaHeader = `${delimiter}Content-Type: ${mime}\r\nContent-Transfer-Encoding: binary\r\n\r\n`;

  const metaBytes = new TextEncoder().encode(metaPart);
  const mediaHeaderBytes = new TextEncoder().encode(mediaHeader);
  const closeBytes = new TextEncoder().encode(closeDelimiter);
  const bodyBytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  const fullLength = metaBytes.length + mediaHeaderBytes.length + bodyBytes.length + closeBytes.length;
  const combined = new Uint8Array(fullLength);
  let offset = 0;
  combined.set(metaBytes, offset);
  offset += metaBytes.length;
  combined.set(mediaHeaderBytes, offset);
  offset += mediaHeaderBytes.length;
  combined.set(bodyBytes, offset);
  offset += bodyBytes.length;
  combined.set(closeBytes, offset);

  const uploadRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": `multipart/related; boundary=${boundary}`,
    },
    body: combined,
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    console.error("GDrive OAuth upload failed:", uploadRes.status, errText);
    return null;
  }

  const fileData = (await uploadRes.json()) as { id?: string };
  if (!fileData?.id) return null;

  return {
    id: fileData.id,
    viewUrl: `https://lh3.googleusercontent.com/d/${fileData.id}`,
  };
}

export async function streamFromGoogleDrive(
  env: AppEnv,
  fileId: string,
  rangeHeader?: string | null,
): Promise<Response> {
  // 1. Direct high-speed public stream from Google CDN (No tokens required, zero-rate-limit):
  const publicUrl = `https://drive.google.com/uc?id=${fileId}&export=download`;
  try {
    const publicRes = await fetch(publicUrl, {
      headers: rangeHeader ? { Range: rangeHeader } : {},
      redirect: "follow",
    });

    if (publicRes.ok || publicRes.status === 206) {
      const responseHeaders = new Headers();
      const forwardHeaders = [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
        "etag",
        "last-modified",
      ];
      for (const h of forwardHeaders) {
        const val = publicRes.headers.get(h);
        if (val) responseHeaders.set(h, val);
      }
      if (!responseHeaders.has("accept-ranges")) {
        responseHeaders.set("accept-ranges", "bytes");
      }
      responseHeaders.set("cache-control", "public, max-age=31536000, immutable");

      return new Response(publicRes.body, {
        status: publicRes.status,
        headers: responseHeaders,
      });
    }
  } catch (err) {
    console.warn("Direct public stream attempt failed, checking OAuth fallback:", err);
  }

  // 2. OAuth API fallback if available
  const accessToken = await getGDriveAccessToken(env);
  if (!accessToken) {
    return new Response("Media streaming temporarily unavailable", { status: 503 });
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
  };
  if (rangeHeader) {
    headers["Range"] = rangeHeader;
  }

  const driveRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers,
  });

  if (!driveRes.ok && driveRes.status !== 206) {
    return new Response("Failed to fetch media from Google Drive", { status: driveRes.status });
  }

  const responseHeaders = new Headers();
  const forwardHeaders = [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "etag",
    "last-modified",
  ];
  for (const h of forwardHeaders) {
    const val = driveRes.headers.get(h);
    if (val) responseHeaders.set(h, val);
  }
  if (!responseHeaders.has("accept-ranges")) {
    responseHeaders.set("accept-ranges", "bytes");
  }
  responseHeaders.set("cache-control", "public, max-age=31536000, immutable");

  return new Response(driveRes.body, {
    status: driveRes.status,
    headers: responseHeaders,
  });
}
