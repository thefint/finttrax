// AI coach. POST {system, messages} with header x-sync-key: <SYNC_KEY>, so only you can use the Anthropic key.
import { timingSafeEqual } from "node:crypto";

function keyOk(given) {
  const a = Buffer.from(String(given || "")), b = Buffer.from(process.env.SYNC_KEY || "");
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).end();
  if (!process.env.SYNC_KEY) return res.status(500).json({ error: "SYNC_KEY isn't set in Vercel." });
  if (!keyOk(req.headers["x-sync-key"])) return res.status(401).json({ error: "Wrong sync key." });

  try {
    let body = req.body;
    if (typeof body === "string") body = JSON.parse(body);

    const payload = {
      model: "claude-sonnet-4-6",
      max_tokens: 1000,
      system: body.system,
      messages: body.messages,
    };

    console.log("Sending messages count:", payload.messages?.length);
    console.log("First message role:", payload.messages?.[0]?.role);
    console.log("Last message role:", payload.messages?.[payload.messages?.length-1]?.role);

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(payload),
    });

    const rawText = await response.text();
    console.log("Anthropic raw:", rawText.substring(0, 500));
    const data = JSON.parse(rawText);
    res.status(200).json(data);
  } catch (err) {
    console.log("Error:", err.message);
    res.status(500).json({ error: err.message });
  }
}
