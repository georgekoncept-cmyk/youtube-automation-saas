/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Editing stage renders MP4s with the bundled static FFmpeg binary
  // (~77 MB). Keep it external (never bundled by webpack) and trace it
  // — plus the caption font — only into the two worker functions that
  // can trigger a render, so other functions stay small. Vercel's
  // function size limit is 250 MB unzipped, so this fits.
  serverExternalPackages: ["ffmpeg-static"],
  outputFileTracingIncludes: {
    "/api/worker/run": [
      "./node_modules/ffmpeg-static/ffmpeg",
      "./node_modules/dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf",
    ],
    "/api/cron/worker": [
      "./node_modules/ffmpeg-static/ffmpeg",
      "./node_modules/dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf",
    ],
  },
};

export default nextConfig;
