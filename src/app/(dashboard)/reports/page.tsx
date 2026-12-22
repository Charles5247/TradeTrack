'use client';
import { TranslatedText, useCopy } from '@/i18n/text';


import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, TrendingUp, Package, DollarSign, BarChart3, AlertTriangle } from 'lucide-react';
import { csvCell } from '@/lib/accounting/reconciliation';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Skeleton } from '@/components/ui/skeleton';
import { StatCard } from '@/components/ui/stat-card';
import { ErrorState } from '@/components/ui/error-state';
import { EmptyState } from '@/components/ui/empty-state';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  PieChart, Pie, Cell, Legend,
} from 'recharts';
import { createClient } from '@/lib/supabase/client';
import { formatCurrency } from '@/lib/utils/format';
import { downloadTablePDF } from '@/lib/pdf/table-pdf';
import { AccessGuard } from '@/components/shared/access-guard';
import { countsAsCompletedSale } from '@/lib/sales/effective-sale';
import { useRealtimeSync } from '@/hooks/use-realtime-sync';
import { useAuthStore } from '@/store';

type ReportPeriod = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly' | 'custom';

async function fetchReport(period: ReportPeriod, fromDate: string, toDate: string) {
  const supabase = createClient();
  const now = new Date();
  let startDate: Date;

  switch (period) {
    case 'daily': startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate()); break;
    case 'weekly': startDate = new Date(now.getTime() - 7 * 86400000); break;
    case 'monthly': startDate = new Date(now.getFullYear(), now.getMonth(), 1); break;
    case 'quarterly': startDate = new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1); break;
    case 'yearly': startDate = new Date(now.getFullYear(), 0, 1); break;
    case 'custom': {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate) || fromDate > toDate) throw new Error('Choose a valid start and end date.');
      startDate = new Date(`${fromDate}T00:00:00`);
      break;
    }
  }
  const endDate = period === 'custom' ? new Date(`${toDate}T00:00:00`) : new Date(now.getFullYear(), now.getMonth(), now.getDate());
  endDate.setDate(endDate.getDate() + 1);

  const salesRows: Array<{ id: string; total: number; status: string; created_at: string; payment_method: string; financial_reversals?: { kind: string }[] }> = [];
  const itemRows: Array<{ sale_id: string; product_id: string; quantity: number; total: number; cost_price: number | null; product: { name?: string } | null }> = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.from('sales')
      .select('id,total,payment_method,status,created_at,financial_reversals(kind)')
      .gte('created_at', startDate.toISOString()).lt('created_at', endDate.toISOString())
      .eq('status', 'completed').order('id').range(offset, offset + 999);
    if (error) throw new Error(error.message);
    salesRows.push(...((data || []) as unknown as typeof salesRows));
    if (!data || data.length < 1000) break;
  }
  const sales = salesRows.filter(countsAsCompletedSale);
  const completedSaleIds = new Set(sales.map(sale => sale.id));
  const saleIds = [...completedSaleIds];
  for (let batch = 0; batch < saleIds.length; batch += 200) {
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await supabase.from('sale_items')
        .select('sale_id,product_id,quantity,total,cost_price,product:products(name)')
        .in('sale_id', saleIds.slice(batch, batch + 200)).order('id').range(offset, offset + 999);
      if (error) throw new Error(error.message);
      itemRows.push(...(data || []) as unknown as typeof itemRows);
      if (!data || data.length < 1000) break;
    }
  }
  const items = itemRows;

  const totalRevenue = sales.reduce((s, r) => s + r.total, 0);
  let costedUnits = 0;
  let uncostedUnits = 0;
  let costedRevenue = 0;
  let totalCost = 0;
  for (const item of items) {
    const unitCost = typeof item.cost_price === 'number' && item.cost_price > 0 ? item.cost_price : null;
    if (unitCost !== null) {
      costedUnits += item.quantity;
      costedRevenue += item.total;
      totalCost += unitCost * item.quantity;
    } else {
      uncostedUnits += item.quantity;
    }
  }
  const totalUnits = costedUnits + uncostedUnits;
  const costCoveragePercent = totalUnits > 0 ? (costedUnits / totalUnits) * 100 : 100;
  const grossProfit = costedUnits > 0 ? (uncostedUnits > 0 ? costedRevenue - totalCost : totalRevenue - totalCost) : null;
  const profitMargin =
    grossProfit !== null
      ? (uncostedUnits > 0
          ? (costedRevenue > 0 ? (grossProfit / costedRevenue) * 100 : 0)
          : (totalRevenue > 0 ? (grossProfit / totalRevenue) * 100 : 0))
      : null;

  // Top products
  const productMap: Record<string, { name: string; quantity: number; revenue: number }> = {};
  items.forEach((i) => {
    const pid = i.product_id;
    if (!productMap[pid]) {
      productMap[pid] = {
        name: (i.product as { name?: string } | null)?.name || 'Unknown',
        quantity: 0,
        revenue: 0,
      };
    }
    productMap[pid].quantity += i.quantity;
    productMap[pid].revenue += i.total;
  });
  const topProducts = Object.values(productMap)
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 10);

  // Payment method breakdown
  const pmMap: Record<string, number> = {};
  sales.forEach((p) => {
    pmMap[p.payment_method] = (pmMap[p.payment_method] || 0) + p.total;
  });
  const pmChartData = Object.entries(pmMap).map(([method, total]) => ({ method, total }));

  // Daily revenue breakdown
  const dailyMap: Record<string, number> = {};
  sales.forEach((s) => {
    const day = new Date(s.created_at).toLocaleDateString('en-NG', { month: 'short', day: 'numeric' });
    dailyMap[day] = (dailyMap[day] || 0) + s.total;
  });
  const dailyChart = Object.entries(dailyMap).map(([date, total]) => ({ date, total }));

  return {
    summary: {
      total_transactions: sales.length,
      total_revenue: totalRevenue,
      total_cost: totalCost,
      gross_profit: grossProfit,
      profit_margin: profitMargin,
      costed_units: costedUnits,
      uncosted_units: uncostedUnits,
      cost_coverage_percent: costCoveragePercent,
      avg_sale: sales.length > 0 ? totalRevenue / sales.length : 0,
    },
    topProducts,
    pmChartData,
    dailyChart,
  };
}

const PIE_COLORS = ['var(--c-chart1)', 'var(--c-chart2)', 'var(--c-chart3)', 'var(--c-chart4)', 'var(--c-chart5)'];

export default function ReportsPage() {
  return (
    <AccessGuard allow={['business_owner', 'admin']}>
      <ReportsPageInner />
    </AccessGuard>
  );
}

function ReportsPageInner() {
  const copy = useCopy();
  const { user } = useAuthStore();
  useRealtimeSync(['sales', 'financial_reversals'], user?.organization_id, ['reports']);
  const [period, setPeriod] = useState<ReportPeriod>('monthly');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['reports', user?.organization_id, period, fromDate, toDate],
    queryFn: () => fetchReport(period, fromDate, toDate),
    enabled: period !== 'custom' || (Boolean(fromDate && toDate) && fromDate <= toDate),
  });

  const exportCSV = () => {
    if (!data?.topProducts) return;
    const headers = ['Product', 'Units Sold', 'Revenue'];
    const rows = data.topProducts.map((p) => [p.name, p.quantity, p.revenue]);
    const csv = [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `report-${period}-${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportPDF = () => {
    if (!data?.topProducts) return;
    const headers = ['Product', 'Units Sold', 'Revenue'];
    const rows = data.topProducts.map((p) => [p.name, p.quantity, formatCurrency(p.revenue)]);
    const s = data.summary;
    const marginText = s?.profit_margin !== null && s?.profit_margin !== undefined
      ? ` · Profit margin ${s.profit_margin.toFixed(1)}%`
      : '';
    const subtitle = s
      ? `${s.total_transactions} transactions · Revenue ${formatCurrency(s.total_revenue)}${marginText}`
      : undefined;
    downloadTablePDF({
      title: `Reports & Analytics — ${period.charAt(0).toUpperCase() + period.slice(1)}`,
      subtitle,
      headers,
      rows,
      filename: `report-${period}-${new Date().toISOString().split('T')[0]}.pdf`,
    });
  };

  const summary = data?.summary;
  if (error) return <div className="space-y-6"><h1 className="tt-page-title"><TranslatedText text={"Reports & Analytics"} /></h1><ErrorState body={error.message} onRetry={() => refetch()} /></div>;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div>
          <h1 className="tt-page-title"><TranslatedText text={"Reports & Analytics"} /></h1>
          <p className="tt-muted text-sm"><TranslatedText text={"Business performance insights"} /></p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-3 sm:w-auto">
          <Select value={period} onValueChange={(v) => setPeriod(v as ReportPeriod)}>
            <SelectTrigger className="w-full sm:w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="daily"><TranslatedText text={"Today"} /></SelectItem>
              <SelectItem value="weekly"><TranslatedText text={"This Week"} /></SelectItem>
              <SelectItem value="monthly"><TranslatedText text={"This Month"} /></SelectItem>
              <SelectItem value="quarterly"><TranslatedText text={"This Quarter"} /></SelectItem>
              <SelectItem value="yearly"><TranslatedText text={"This Year"} /></SelectItem>
              <SelectItem value="custom">Custom dates</SelectItem>
            </SelectContent>
          </Select>
          {period === 'custom' && <><label className="text-sm">From <input aria-label="Report from date" type="date" value={fromDate} onChange={event => setFromDate(event.target.value)} className="block min-h-11 rounded-lg border border-border bg-background px-2" /></label><label className="text-sm">To <input aria-label="Report to date" type="date" value={toDate} min={fromDate} onChange={event => setToDate(event.target.value)} className="block min-h-11 rounded-lg border border-border bg-background px-2" /></label></>}
          <Button variant="outline" onClick={exportCSV}>
            <Download className="h-4 w-4 mr-2" /><TranslatedText text={"Export"} /></Button>
          <Button variant="outline" onClick={exportPDF}>
            <Download className="h-4 w-4 mr-2" /><TranslatedText text={"PDF"} /></Button>
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label={copy("Total transactions")} value={summary?.total_transactions || 0} icon={BarChart3} loading={isLoading} />
        <StatCard label={copy("Total revenue")} value={formatCurrency(summary?.total_revenue || 0)} icon={DollarSign} loading={isLoading} />
        <StatCard
          label={copy("Gross profit")}
          value={summary?.gross_profit === null ? '—' : formatCurrency(summary?.gross_profit || 0)}
          icon={TrendingUp}
          loading={isLoading}
        />
        <StatCard
          label={copy("Profit margin")}
          value={summary?.profit_margin === null ? '—' : `${(summary?.profit_margin || 0).toFixed(1)}%`}
          icon={Package}
          loading={isLoading}
        />
      </div>

      {!isLoading && (summary?.uncosted_units ?? 0) > 0 && (
        <div
          role="status"
          className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-foreground"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div>
            {(summary?.costed_units ?? 0) === 0 ? (
              <span>
                Cost prices are missing for all {summary?.uncosted_units} sold unit(s) in this period. Gross profit and margin are hidden until buying costs are recorded.
              </span>
            ) : (
              <span>
                {summary?.uncosted_units} sold unit(s) have no recorded cost price ({(summary?.cost_coverage_percent ?? 0).toFixed(1)}% cost coverage). Gross profit and margin reflect costed items only.
              </span>
            )}
          </div>
        </div>
      )}

      {/* Charts */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="tt-section-title"><TranslatedText text={"Revenue by Day"} /></CardTitle>
            <CardDescription><TranslatedText text={"Daily revenue breakdown"} /></CardDescription>
          </CardHeader>
          <CardContent>
            {isLoading ? <Skeleton className="h-48 w-full" /> : !data?.dailyChart.length ? <EmptyState icon={BarChart3} title={copy("No revenue for this period")} body={copy("Choose another period or return after a completed sale.")} /> : (
              <ResponsiveContainer width="100%" height={220}>
                <BarChart data={data?.dailyChart || []}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis dataKey="date" tick={{ fontSize: 11 }} tickLine={false} axisLine={false} />
                  <YAxis tick={{ fontSize: 11 }} tickLine={false} axisLine={false} tickFormatter={(v) => `₦${(v/1000).toFixed(0)}k`} />
                  <Tooltip formatter={(v) => formatCurrency(Number(v))} contentStyle={{ background: 'var(--card)', border: '1px solid var(--border)', borderRadius: '8px' }} />
                  <Bar dataKey="total" fill="var(--primary)" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="tt-section-title"><TranslatedText text={"Payment Methods"} /></CardTitle>
            <CardDescription><TranslatedText text={"Revenue by payment method"} /></CardDescription>
          </CardHeader>
          <CardContent>
            {isLoading ? <Skeleton className="h-48 w-full" /> : !data?.pmChartData.length ? <EmptyState icon={DollarSign} title={copy("No payment data")} body={copy("Completed sales will show your payment-method mix here.")} /> : (
              <ResponsiveContainer width="100%" height={220}>
                <PieChart>
                  <Pie
                    data={data?.pmChartData || []}
                    cx="50%"
                    cy="50%"
                    outerRadius={80}
                    dataKey="total"
                    nameKey="method"
                    label={(props: { method?: string; percent?: number }) => `${props.method ?? ''} ${((props.percent ?? 0) * 100).toFixed(0)}%`}
                    labelLine={false}
                  >
                    {(data?.pmChartData || []).map((_, i) => (
                      <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip formatter={(v) => formatCurrency(Number(v))} />
                  <Legend />
                </PieChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Top Products */}
      <Card>
        <CardHeader>
          <CardTitle className="tt-section-title"><TranslatedText text={"Top Selling Products"} /></CardTitle>
          <CardDescription><TranslatedText text={"Products by revenue for selected period"} /></CardDescription>
        </CardHeader>
        <CardContent className="min-w-0 overflow-hidden p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>#</TableHead>
                <TableHead><TranslatedText text={"Product"} /></TableHead>
                <TableHead><TranslatedText text={"Units Sold"} /></TableHead>
                <TableHead><TranslatedText text={"Revenue"} /></TableHead>
                <TableHead><TranslatedText text={"% of Total"} /></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                [...Array(5)].map((_, i) => (
                  <TableRow key={i}>
                    {[...Array(5)].map((_, j) => <TableCell key={j}><Skeleton className="h-4 w-full" /></TableCell>)}
                  </TableRow>
                ))
              ) : !data?.topProducts.length ? <TableRow><TableCell colSpan={5}><EmptyState icon={Package} title={copy("No products sold in this period")} /></TableCell></TableRow> : (data?.topProducts || []).map((p, i) => (
                <TableRow key={i}>
                  <TableCell className="font-bold tt-muted">{i + 1}</TableCell>
                  <TableCell className="font-medium">{p.name}</TableCell>
                  <TableCell>{p.quantity}</TableCell>
                  <TableCell className="font-semibold">{formatCurrency(p.revenue)}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 bg-muted rounded-full h-1.5">
                        <div
                          className="bg-primary h-1.5 rounded-full"
                          style={{ width: `${((p.revenue / (summary?.total_revenue || 1)) * 100).toFixed(0)}%` }}
                        />
                      </div>
                      <span className="text-xs tt-muted w-8 text-right">
                        {((p.revenue / (summary?.total_revenue || 1)) * 100).toFixed(0)}%
                      </span>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
