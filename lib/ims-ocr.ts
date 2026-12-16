import path from 'node:path';
import { createWorker, type Worker } from 'tesseract.js';

let ready: Promise<Worker> | null = null;

function getWorker() {
  // One worker per server instance: loading the model is the slow part.
  ready ??= createWorker('captcha_digits', 1, {
    langPath: path.join(process.cwd(), 'lib/tessdata'),
    gzip: false,
    cacheMethod: 'none',
  });
  return ready;
}

/** Reads the short numeric CAPTCHA image IMS serves at sign-in (locals only). */
export async function solveCaptchaImage(bytes: Buffer): Promise<string> {
  const worker = await getWorker().catch(error => {
    ready = null;
    throw error;
  });
  try {
    // A stuck worker must not hold the sign-in route open until its timeout.
    const reading = worker.recognize(bytes);
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('OCR timed out')), 10_000));
    const { data } = await Promise.race([reading, timeout]);
    return data.text.replace(/\D/g, '');
  } catch (error) {
    ready = null;
    void worker.terminate().catch(() => {});
    throw error;
  }
}
