// "Müzik odası" -> "muzik-odasi-k7qp". The random ending keeps strangers from guessing the link.
export function makeRoomId(title, random = n => crypto.getRandomValues(new Uint32Array(1))[0] % n) {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes
  const slug = title.toLowerCase().replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'room';
  return `${slug}-${Array.from({ length: 4 }, () => letters[random(letters.length)]).join('')}`;
}

// A readable title for a link whose real name we haven't heard yet.
export function nameFromId(id) {
  const words = id.split('-').filter(Boolean);
  if (words.length > 1) words.pop();
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// What to send back to a server that has forgotten the room.
// Music carries on after a short interruption; after a longer one it waits, paused where it was.
export function whatToRestore(saved, now) {
  if (!saved?.current && !saved?.queue?.length) return null;
  const away = now - (saved.savedAt ?? 0);
  const playing = !!saved.playing && away < 60_000;
  const position = (saved.position ?? 0) + (playing ? away / 1000 : 0);
  return { current: saved.current, queue: saved.queue ?? [], autoplay: saved.autoplay, position, playing };
}

const FACES = ['🦇', '🐺', '🐍', '🦂', '🐗', '🦉', '💀', '👹', '🐉', '🐏', '🕷️', '🔥'];
export function faceFor(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return FACES[h % FACES.length];
}
