import Link from "next/link";
import { ArrowRight, Check, Package, ReceiptText, ShoppingBag, WifiOff } from "lucide-react";
import { TranslatedText as T } from "@/i18n/text";

/** Static sample preview; no merchant data or offline state is read here. */
export function Hero() {
  return <section className="relative isolate overflow-hidden border-b border-border bg-[var(--c-bgAlt)]">
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_90%_10%,color-mix(in_oklch,var(--c-primary),transparent_88%),transparent_38%)]" />
    <div className="relative mx-auto max-w-6xl px-4 pb-16 pt-12 sm:px-6 sm:pb-24 sm:pt-20">
      <div className="mx-auto max-w-4xl text-center">
        <p className="tt-eyebrow mx-auto mb-6 inline-flex items-center gap-2 rounded-full border border-primary/20 bg-primary/5 px-4 py-2 text-primary"><span className="h-2 w-2 rounded-full bg-primary" /><T text="Built for Nigerian retail" /></p>
        <h1 className="market-display text-[clamp(2.75rem,7vw,6rem)] leading-[1.02] tracking-tight"><T text="Your shop. Your numbers." /><br /><span className="text-primary"><T text="Your next move." /></span></h1>
        <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-xl"><T text="Record every sale, stay on top of stock, and understand your business. Built for the realities of trading in Nigeria — including unreliable internet." /></p>
        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <Link href="/signup" className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-primary px-6 py-3 font-semibold text-primary-foreground shadow-lg shadow-primary/15 transition-transform hover:-translate-y-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary sm:w-auto"><T text="Start 30-day free trial" /><ArrowRight className="h-4 w-4" /></Link>
          <Link href="#how-it-works" className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border border-border bg-card px-6 py-3 font-semibold transition-colors hover:bg-secondary sm:w-auto"><T text="See how it works" /></Link>
        </div>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-sm text-muted-foreground">{["No payment needed to start", "Android and Windows", "Set up online, sell offline"].map(text => <span key={text} className="inline-flex items-center gap-1.5"><Check className="h-4 w-4 shrink-0 text-primary" /><T text={text} /></span>)}</div>
      </div>

      <div className="relative mx-auto mt-14 max-w-5xl sm:mt-20">
        <div aria-hidden="true" className="pointer-events-none absolute -inset-5 rounded-[2.5rem] bg-primary/10 blur-3xl" />
        <div className="relative grid overflow-hidden rounded-[1.75rem] border border-border bg-card shadow-2xl shadow-primary/10 md:grid-cols-[220px_1fr]">
          <div className="border-b border-border bg-[var(--c-bgAlt)] p-5 md:border-b-0 md:border-r md:p-6">
            <div className="flex items-center gap-2 font-bold"><span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground"><ShoppingBag className="h-4 w-4" /></span>TracKasuwa</div>
            <p className="mt-8 text-xs font-semibold uppercase tracking-wider text-muted-foreground"><T text="Your workspace" /></p>
            <div className="mt-3 flex gap-2 overflow-x-auto md:flex-col">
              <div className="flex min-w-max items-center gap-2 rounded-lg bg-primary px-3 py-2.5 text-sm font-semibold text-primary-foreground"><ReceiptText className="h-4 w-4" /><T text="Sales" /></div>
              <div className="flex min-w-max items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-muted-foreground"><Package className="h-4 w-4" /><T text="Stock" /></div>
              <div className="flex min-w-max items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-muted-foreground"><WifiOff className="h-4 w-4" /><T text="Offline ready" /></div>
            </div>
            <p className="mt-8 hidden text-xs leading-relaxed text-muted-foreground md:block"><T text="Illustrative preview, not live business results." /></p>
          </div>
          <div className="min-w-0 p-5 sm:p-8">
            <div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-sm text-muted-foreground"><T text="A clearer view of your day" /></p><h2 className="mt-1 text-2xl font-semibold sm:text-3xl"><T text="Today at your shop" /></h2></div><span className="rounded-full border border-border bg-secondary px-3 py-1.5 text-xs font-semibold"><T text="Sample data" /></span></div>
            <div className="mt-7 grid gap-3 sm:grid-cols-3">
              <div className="rounded-2xl bg-primary p-5 text-primary-foreground sm:col-span-2"><p className="text-sm opacity-85"><T text="Sales recorded" /></p><p className="mt-3 text-[clamp(2rem,4vw,3.5rem)] font-semibold tracking-tight tabular-nums">₦148,500</p><p className="mt-3 text-sm opacity-85"><T text="Cash and transfer, together in one view" /></p></div>
              <div className="rounded-2xl border border-border bg-secondary p-5"><Package className="h-5 w-5 text-primary" /><p className="mt-4 text-3xl font-semibold tabular-nums">6</p><p className="mt-1 text-sm text-muted-foreground"><T text="Items to restock" /></p></div>
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2"><div className="flex items-center justify-between rounded-xl border border-border px-4 py-3 text-sm"><span className="text-muted-foreground"><T text="Cash" /></span><strong className="tabular-nums">₦86,000</strong></div><div className="flex items-center justify-between rounded-xl border border-border px-4 py-3 text-sm"><span className="text-muted-foreground"><T text="Transfer" /></span><strong className="tabular-nums">₦62,500</strong></div></div>
            <div className="mt-4 flex items-start gap-3 rounded-xl border border-primary/20 bg-primary/5 p-4"><WifiOff className="mt-0.5 h-5 w-5 shrink-0 text-primary" /><div><p className="text-sm font-semibold"><T text="Keep selling when the network drops" /></p><p className="mt-1 text-xs leading-relaxed text-muted-foreground"><T text="Set up online first. Record sales offline, then sync when connected." /></p></div></div>
            <p className="mt-4 text-center text-xs text-muted-foreground md:hidden"><T text="Illustrative preview, not live business results." /></p>
          </div>
        </div>
      </div>
      <p className="mt-8 text-center text-sm text-muted-foreground"><T text="Prefer a guided setup?" />{" "}<Link href="/contact#installation" className="font-semibold text-primary underline underline-offset-4"><T text="Talk to our team" /></Link></p>
    </div>
  </section>;
}
