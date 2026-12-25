import { MarketingNav } from "@/components/marketing/marketing-nav";
import { MarketingFooter } from "@/components/marketing/marketing-footer";
import { WhatsAppLink } from '@/components/marketing/whatsapp-link';
import Script from "next/script";

/**
 * Public marketing route group layout — no auth check, no dashboard
 * chrome. Wraps every page under src/app/(marketing)/ (Home, Pricing,
 * Features, Download) with the Retail design system's sticky,
 * scroll-aware nav + footer shell (Step 4/10 of the design handoff's
 * build order — see docs/CHANGELOG.md).
 *
 * Middleware (src/lib/supabase/middleware.ts) explicitly allows every
 * route rendered by this layout to pass through without a session —
 * see PUBLIC_MARKETING_ROUTES there.
 */
export default function MarketingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div
      className="tt-marketing min-h-screen flex flex-col"
      style={{ background: "var(--c-bg)", color: "var(--c-text)" }}
    >
      <MarketingNav />
      <main className="flex-1">{children}</main>
      <MarketingFooter />
      <WhatsAppLink floating />
      <Script
        id="plerdy-code"
        data-plerdy_code="1"
        strategy="afterInteractive"
        dangerouslySetInnerHTML={{
          __html: `(function(w,d){
  if(w.__plerdyCode)return;
  w.__plerdyCode=1;
  w._protocol=w.location.protocol=="https:"?"https://":"http://";
  w._site_hash_code="1b7059cc3302fbc7fbbb6758d12050f9";
  w._suid=85413;
  var s=d.createElement("script");
  s.async=true;
  s.referrerPolicy="strict-origin-when-cross-origin";
  s.src="https://a.plerdy.com/public/js/click/main.js?v="+Math.floor(Date.now()/300000);
  d.head.appendChild(s);
})(window,document);`,
        }}
      />
    </div>
  );
}
