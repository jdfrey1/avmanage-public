const { execFile } = require('child_process');

// Photos from phones: iPhones send HEIC, which browsers other than Safari can't show. HEIC/HEIF is
// converted to JPEG (ImageMagick with libheif); other formats are kept as they are. Also reads the
// date the photo was taken from its EXIF data.

const isHeic = (mime, filename) => /hei[cf]/i.test(mime || '') || /\.hei[cf]$/i.test(filename || '');

function magick(args, input) {
  return new Promise((resolve, reject) => {
    const p = execFile('magick', args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr?.toString().trim() || err.message)) : resolve(stdout));
    p.stdin.end(input);
  });
}

// "2026:12:19 07:46:49" (the camera's local time) → "2026-12-19"; null if there is none.
async function takenDate(buffer, heic = false) {
  try {
    const out = (await magick([heic ? 'heic:-' : '-', '-format', '%[EXIF:DateTimeOriginal]', 'info:'], buffer)).toString().trim();
    const m = out.match(/^(\d{4}):(\d{2}):(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  } catch { return null; }
}

// → { buffer, filename, mime } that a browser can display.
async function toBrowserImage(buffer, filename, mime) {
  if (!isHeic(mime, filename)) return { buffer, filename, mime };
  const jpeg = await magick(['heic:-', '-auto-orient', '-quality', '88', 'jpg:-'], buffer);
  return { buffer: jpeg, filename: (filename || 'photo').replace(/\.[^.]*$/, '') + '.jpg', mime: 'image/jpeg' };
}

// A JPEG no larger than 2000 px, for Claude to read (keeps it well under the API's image size limit).
async function forReading(buffer, mime, filename) {
  const input = isHeic(mime, filename) ? 'heic:-' : '-';
  return magick([input, '-auto-orient', '-resize', '2000x2000>', '-quality', '85', 'jpg:-'], buffer);
}

module.exports = { isHeic, takenDate, toBrowserImage, forReading };
