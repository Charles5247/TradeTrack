import { MerchantReviews } from "@/components/marketing/merchant-reviews";

export default function MerchantReviewsPage() {
  return <div className="mx-auto max-w-5xl space-y-6 px-4 py-8">
    <div>
      <h1 className="tt-page-title">Merchant reviews</h1>
      <p className="tt-muted mt-2">Read and write reviews without leaving your workspace.</p>
    </div>
    <MerchantReviews editable />
  </div>;
}
