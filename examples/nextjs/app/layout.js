export const metadata = { title: 'Oxarium SDK example' };

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>
        {children}
        {/* Cookieless page views; the platform serves the tag on the app's own hostname. */}
        <script defer src="/_oxarium/a.js" />
      </body>
    </html>
  );
}
