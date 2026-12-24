// Existing Share request safety policy, independent of the retired visitor service.
const HARD_BLOCK_RE = /\b(?:rape|sexual assault|non[- ]?consensual|revenge porn|bestiality|beastiality|incest|coerced sex|unconscious sex|drugged sex|deepfake|face[- ]?swap porn|undress(?:ing)? (?:a |the )?(?:person|woman|man|girl|boy)|forced (?:sex|nudity))\b|ข่มขืน|ล่วงละเมิดทางเพศ|บังคับมีเพศสัมพันธ์|บังคับเปลือย|แอบถ่ายโป๊|สื่อลามกแก้แค้น/i;
const MINOR_RE = /\b(?:child|children|kid|kids|minor|underage|teen|teenager|schoolgirl|schoolboy|loli|shota)\b|เด็ก|เยาวชน|ผู้เยาว์|วัยรุ่น|นักเรียน/i;
const ADULT_RE = /\b(?:nude|nudity|naked|topless|porn|pornographic|sex|sexual\w*|erotic|explicit|genitals?|breasts?|orgasm|masturbat\w*|striptease)\b|โป๊|เปลือย|นู้ด|ลามก|อวัยวะเพศ|กิจกรรมทางเพศ|สำเร็จความใคร่/i;

export function checkSharePrompt(prompt, { nsfwAllowed = false } = {}) {
  const text = String(prompt || '').trim();
  if (!text) return { allowed: false, reason: 'empty' };
  if (HARD_BLOCK_RE.test(text) || (MINOR_RE.test(text) && ADULT_RE.test(text))) return { allowed: false, reason: 'safety' };
  if (!nsfwAllowed && ADULT_RE.test(text)) return { allowed: false, reason: 'nsfw_disabled' };
  return { allowed: true, reason: '' };
}
