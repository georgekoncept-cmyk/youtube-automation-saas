import "./globals.css";

export const metadata = {
  title: "YouTube Automation SaaS",
  description: "Hands-off YouTube publishing: dashboard plus built-in automation engine.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
