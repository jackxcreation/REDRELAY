(function () {
  "use strict";
  if (document.querySelector('script[type="application/ld+json"]')) return;
  var s = document.createElement("script");
  s.type = "application/ld+json";
  s.textContent = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      "@id": "https://redrelay.onrender.com/#website",
      "url": "https://redrelay.onrender.com/",
      "name": "RedRelay",
      "alternateName": [
        "RedRelay Cloud",
        "RedRelay Edge Redis",
        "REDRELAY"
      ],
      "description": "Edge Redis Cloud Platform for Android Termux, PC, Render & GitHub Actions with zero open ports and 1-line REDRELAY_URI SDK.",
      "inLanguage": "en-IN"
    },
    {
      "@type": "Organization",
      "@id": "https://redrelay.onrender.com/#organization",
      "name": "RedRelay",
      "url": "https://redrelay.onrender.com/",
      "logo": "https://redrelay.onrender.com/favicon.svg",
      "founder": {
        "@type": "Person",
        "name": "Chandan Tripathy",
        "alternateName": "jackxcreation",
        "url": "https://github.com/jackxcreation"
      },
      "sameAs": [
        "https://github.com/jackxcreation/REDRELAY",
        "https://www.npmjs.com/package/redrelay",
        "https://www.npmjs.com/package/redrelay-sdk"
      ]
    },
    {
      "@type": "SoftwareApplication",
      "@id": "https://redrelay.onrender.com/#software",
      "name": "RedRelay Edge Redis Cloud",
      "applicationCategory": "DeveloperApplication",
      "operatingSystem": "Android (Termux), Windows, macOS, Linux, Docker, Cloud",
      "softwareVersion": "3.2.7",
      "url": "https://redrelay.onrender.com/",
      "downloadUrl": "https://www.npmjs.com/package/redrelay",
      "image": "https://redrelay.onrender.com/og-banner.svg",
      "author": {
        "@id": "https://redrelay.onrender.com/#organization"
      },
      "offers": {
        "@type": "Offer",
        "price": "0",
        "priceCurrency": "INR"
      },
      "featureList": [
        "Zero open router ports via outbound TLS WebSocket reverse relay",
        "32 isolated Redis databases (DB 0-31) with scoped jrt_ HMAC tokens",
        "Android F-Droid Termux, PC, Render Cloud and GitHub Actions Blue-Green support",
        "1-line REDRELAY_URI drop-in ioredis SDK",
        "1-click zero-downtime live node switch",
        "AES-256-GCM RRB3 encrypted backups and S3/R2 disaster recovery"
      ]
    },
    {
      "@type": "FAQPage",
      "@id": "https://redrelay.onrender.com/#faq",
      "mainEntity": [
        {
          "@type": "Question",
          "name": "Does RedRelay require a static IP or router port forwarding?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "No. Your Android phone, PC, or cloud container opens an outbound TLS WebSocket (port 443) to Central Hub. It works behind mobile 4G/5G CGNAT worldwide, home Wi-Fi, and firewalls."
          }
        },
        {
          "@type": "Question",
          "name": "Can I use existing ioredis code with RedRelay?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "Yes. Install redrelay-sdk, paste REDRELAY_URI into .env, and use new RedRelayIORedis() as a drop-in client."
          }
        },
        {
          "@type": "Question",
          "name": "What happens if my phone battery dies or internet drops?",
          "acceptedAnswer": {
            "@type": "Answer",
            "text": "With Auto-Failover and Live Switch, Central Hub restores your latest verified snapshot onto your Render Cloud, PC, or GitHub Standby node and routes traffic transparently without .env changes."
          }
        }
      ]
    }
  ]
});
  (document.head || document.documentElement).appendChild(s);
})();
