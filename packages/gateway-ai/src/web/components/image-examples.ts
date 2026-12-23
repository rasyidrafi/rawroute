export const imagePath = "/v1/images/generations"
export const initialSettings = {
  model: "codex/gpt-image-2", prompt: "", size: "1024x1024", quality: "auto", output_format: "png", background: "auto",
}
export type ImageSettings = typeof initialSettings

export function imageExample(url: string, settings: ImageSettings, language: string) {
  const payload = { ...settings, prompt: settings.prompt.trim() || "A sailboat on a mountain lake at sunrise" }
  const json = JSON.stringify(payload, null, 2)
  const file = `image.${settings.output_format}`
  if (language === "Python") return `import base64, os, requests

response = requests.post(
    "${url}",
    headers={"Authorization": "Bearer " + os.environ["RAWROUTE_API_KEY"]},
    json=${json.replaceAll("\n", "\n    ")},
)
response.raise_for_status()
with open("${file}", "wb") as image:
    image.write(base64.b64decode(response.json()["data"][0]["b64_json"]))`
  if (language === "JavaScript") return `import { writeFile } from "node:fs/promises";

const response = await fetch("${url}", {
  method: "POST",
  headers: {
    Authorization: "Bearer " + process.env.RAWROUTE_API_KEY,
    "Content-Type": "application/json"
  },
  body: JSON.stringify(${json.replaceAll("\n", "\n  ")})
});
if (!response.ok) throw new Error(await response.text());
const { data } = await response.json();
await writeFile("${file}", Buffer.from(data[0].b64_json, "base64"));`
  return `curl -fsS '${url}' \\
  -H "Authorization: Bearer $RAWROUTE_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '${json.replaceAll("'", "'\\''")}' | jq -er '.data[0].b64_json' | base64 -d > ${file}`
}
