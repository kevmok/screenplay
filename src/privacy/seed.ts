import { mulberry32 } from "../motion.js";

export function seedNumber(seed: string | number) {
  if (typeof seed === "number") return seed >>> 0;
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  return h >>> 0;
}

// Only the isolated page gets predictable randomness. Never seed the recorder itself.
function install(random: () => number) {
  Math.random = random;
  const fill = (view: ArrayBufferView) => {
    if (
      !ArrayBuffer.isView(view) ||
      view instanceof DataView ||
      view instanceof Float32Array ||
      view instanceof Float64Array
    )
      throw new DOMException("Expected an integer typed array", "TypeMismatchError");
    if (view.byteLength > 65536) throw new DOMException("Too many bytes", "QuotaExceededError");
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(random() * 256);
    return view;
  };
  Object.defineProperties(crypto, {
    getRandomValues: { configurable: true, value: fill },
    randomUUID: {
      configurable: true,
      value: () => {
        const bytes = new Uint8Array(16);
        fill(bytes);
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        return Array.from(
          bytes,
          (b, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + b.toString(16).padStart(2, "0"),
        ).join("");
      },
    },
  });
}
export function seedScript(seed: string | number) {
  return `(${install.toString()})((${mulberry32.toString()})(${seedNumber(seed)}));`;
}
