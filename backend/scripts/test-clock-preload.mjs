import fs from 'node:fs';

const clockFile = process.env.TEST_CLOCK_FILE;
if (clockFile) {
  const realNow = Date.now.bind(Date);
  Date.now = () => {
    let offset = 0;
    try {
      offset = Number(fs.readFileSync(clockFile, 'utf8').trim()) || 0;
    } catch {}
    return realNow() + offset;
  };
}
