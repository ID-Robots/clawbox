/** Every picture and sound the demo shows, drawn here: nothing is fetched. */

const svg = (w: number, h: number, body: string) =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${body}</svg>`)}`;

/** The picture the assistant "draws": a lighthouse over a calm harbour. */
const HARBOUR = svg(960, 640, `
  <rect width="960" height="640" fill="#16323f"/><rect y="0" width="960" height="250" fill="#f3b27a"/>
  <rect y="190" width="960" height="70" fill="#e98f5f"/><circle cx="640" cy="236" r="62" fill="#fff0d2"/>
  <path d="M0 260 L190 176 L330 246 L470 196 L700 262 L960 210 V340 H0Z" fill="#2c4a57"/>
  <rect y="320" width="960" height="320" fill="#1f4a5c"/>
  <g fill="#f6c795" opacity=".55"><rect x="596" y="336" width="92" height="7" rx="3"/><rect x="572" y="362" width="142" height="7" rx="3"/><rect x="606" y="392" width="70" height="7" rx="3"/><rect x="560" y="424" width="166" height="8" rx="4"/><rect x="600" y="462" width="96" height="8" rx="4"/></g>
  <path d="M120 420 L300 350 L420 430 L360 470 H90Z" fill="#13242c"/>
  <path d="M232 372 L246 170 H292 L306 372Z" fill="#f4efe6"/><path d="M239 270 L242 226 H296 L299 270Z M234 340 L237 300 H301 L304 340Z" fill="#d9542f"/>
  <rect x="244" y="140" width="50" height="32" rx="3" fill="#ffdf9a"/><path d="M238 140 L269 112 L300 140Z" fill="#7d2c1b"/>
  <g transform="translate(700 470)"><path d="M-70 0 H70 L44 34 H-46Z" fill="#c8482a"/><path d="M-4 -4 V-120 L62 -8Z" fill="#f7f1e6"/><path d="M-10 -4 V-96 L-52 -8Z" fill="#e9ddc9"/></g>`);

/** The picture the owner "attaches": a shelf of pots by a window. */
const SHELF = svg(960, 720, `
  <rect width="960" height="720" fill="#e9e4da"/><rect x="560" y="60" width="320" height="380" rx="8" fill="#bcd6dd"/>
  <path d="M720 60 V440 M560 250 H880" stroke="#fbf9f4" stroke-width="16"/><rect y="500" width="960" height="34" fill="#a97b53"/><rect y="534" width="960" height="186" fill="#d8cfc0"/>
  <g transform="translate(180 500)"><path d="M-70 0 L-54 -110 H54 L70 0Z" fill="#c8643f"/><path d="M0 -110 C-90 -170 -110 -260 -60 -300 C-20 -250 -10 -190 0 -110 C10 -210 50 -290 110 -290 C110 -210 60 -150 0 -110Z" fill="#4c7a54"/></g>
  <g transform="translate(420 500)"><rect x="-46" y="-92" width="92" height="92" rx="10" fill="#38596b"/><path d="M-30 -92 C-40 -190 -10 -230 0 -270 C14 -220 40 -190 30 -92Z" fill="#8a7b3e"/></g>
  <g transform="translate(720 500)"><path d="M-60 0 L-46 -84 H46 L60 0Z" fill="#efe9dc"/><g fill="#a5803b"><circle cx="-26" cy="-120" r="26"/><circle cx="20" cy="-140" r="32"/><circle cx="48" cy="-108" r="20"/></g></g>`);

/** A coding run's screenshot: a small habits app. */
const APP_SHOT = svg(960, 600, `
  <rect width="960" height="600" fill="#f7f5f0"/><rect width="960" height="64" fill="#23392f"/><text x="32" y="41" font-family="system-ui" font-size="24" font-weight="700" fill="#f7f5f0">Watering</text>
  <g font-family="system-ui" font-size="20" fill="#22302a"><g transform="translate(32 104)"><rect width="896" height="92" rx="14" fill="#fff"/><text x="28" y="42" font-weight="600">Monstera</text><text x="28" y="70" font-size="16" fill="#66746c">Every 7 days, last on Friday</text><rect x="760" y="26" width="108" height="40" rx="10" fill="#2f7d5b"/><text x="786" y="52" font-size="16" fill="#fff">Watered</text></g>
  <g transform="translate(32 212)"><rect width="896" height="92" rx="14" fill="#fff"/><text x="28" y="42" font-weight="600">Snake plant</text><text x="28" y="70" font-size="16" fill="#66746c">Every 21 days, due tomorrow</text><rect x="760" y="26" width="108" height="40" rx="10" fill="#e6ebe7"/><text x="786" y="52" font-size="16" fill="#22302a">Water</text></g>
  <g transform="translate(32 320)"><rect width="896" height="92" rx="14" fill="#fff"/><text x="28" y="42" font-weight="600">Basil</text><text x="28" y="70" font-size="16" fill="#a34a2a">Every 2 days, 1 day late</text><rect x="760" y="26" width="108" height="40" rx="10" fill="#c9582f"/><text x="790" y="52" font-size="16" fill="#fff">Water</text></g></g>`);

const VIDEO_THUMB = svg(480, 360, `<rect width="480" height="360" fill="#20303a"/><path d="M0 270 L150 170 L260 240 L360 150 L480 230 V360 H0Z" fill="#35505c"/><circle cx="352" cy="92" r="34" fill="#f2c48a"/>`);

/** The demo's own file names, as the box would name them. */
export const DEMO_MEDIA = "/demo/media";

/** Where a picture's address leads on the demo: never to a server. */
export function demoPicture(address: string): string | null {
  if (/^(?:data:|blob:)/.test(address)) return null;
  if (address.includes("i.ytimg.com")) return VIDEO_THUMB;
  if (address.includes("/setup-api/coding-agent/artifacts")) return APP_SHOT;
  if (!address.includes("/setup-api/chat/media")) return null;
  return address.includes("shelf") ? SHELF : HARBOUR;
}

let shelfPng: Promise<Blob> | null = null;
/** The shelf as real PNG bytes: a picked file goes through the chat's own preview, which decodes it. */
export function demoPicturePng(): Promise<Blob> {
  return (shelfPng ??= new Promise<Blob>((resolve) => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 480; canvas.height = 360;
      canvas.getContext("2d")?.drawImage(image, 0, 0, 480, 360);
      canvas.toBlob((blob) => resolve(blob ?? new Blob(["demo"])), "image/png");
    };
    image.onerror = () => resolve(new Blob(["demo"]));
    image.src = SHELF;
  }));
}

/** A few seconds of soft, speech-shaped sound, so a player has a real clip and a real waveform. */
export function demoVoiceClip(seconds = 5): Blob {
  const rate = 16_000;
  const samples = Math.round(seconds * rate);
  const bytes = new DataView(new ArrayBuffer(44 + samples * 2));
  const word = (at: number, text: string) => [...text].forEach((c, i) => bytes.setUint8(at + i, c.charCodeAt(0)));
  word(0, "RIFF"); bytes.setUint32(4, 36 + samples * 2, true); word(8, "WAVEfmt ");
  bytes.setUint32(16, 16, true); bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true);
  bytes.setUint32(24, rate, true); bytes.setUint32(28, rate * 2, true); bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true);
  word(36, "data"); bytes.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    const t = i / rate;
    const syllable = Math.max(0, Math.sin(t * 2 * Math.PI * 2.1 + Math.sin(t * 1.7) * 2));
    const phrase = t % 2.4 < 2 ? 1 : 0;
    const pitch = 128 + 18 * Math.sin(t * 2.3);
    const tone = Math.sin(2 * Math.PI * pitch * t) * 0.6 + Math.sin(2 * Math.PI * pitch * 2 * t) * 0.25 + Math.sin(2 * Math.PI * pitch * 4.1 * t) * 0.1;
    bytes.setInt16(44 + i * 2, Math.round(tone * syllable * phrase * 0.16 * 32767), true);
  }
  return new Blob([bytes.buffer], { type: "audio/wav" });
}
