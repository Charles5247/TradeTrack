'use client';

import * as React from 'react';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'framer-motion';
import { AlertCircle, CheckCircle2, ChevronRight, Loader2, Wrench } from 'lucide-react';
import type { AgentStepEvent } from '@/lib/ai/harness/types';
import { cn } from '@/lib/utils/cn';

export interface ToolCallDisclosureProps {
  steps: AgentStepEvent[];
  isLive?: boolean;
  className?: string;
}

function formatDurationMs(ms?: number): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Compact collapsible pill showing tool execution steps and timings above assistant prose.
 */
export function ToolCallDisclosure({
  steps,
  isLive = false,
  className,
}: ToolCallDisclosureProps) {
  const [expanded, setExpanded] = React.useState(false);
  const reduceMotion = Boolean(useReducedMotion());

  // Deduplicate legacy stored step logs where both 'running' and 'completed'
  // entries were saved for the same (step, toolName), keeping the latest status.
  const dedupedSteps = React.useMemo(() => {
    const byKey = new Map<string, AgentStepEvent>();
    for (const s of steps) {
      byKey.set(`${s.step}:${s.toolName}`, s);
    }
    return Array.from(byKey.values());
  }, [steps]);

  if (dedupedSteps.length === 0) return null;

  const runningSteps = isLive ? dedupedSteps.filter((s) => s.status === 'running') : [];
  const activeStep = runningSteps[runningSteps.length - 1] ?? dedupedSteps[dedupedSteps.length - 1];
  const hasRunning = isLive || runningSteps.length > 0;
  const totalMs = dedupedSteps.reduce((sum, s) => sum + (typeof s.durationMs === 'number' ? s.durationMs : 0), 0);
  const formattedTotal = formatDurationMs(totalMs);

  const summaryText = hasRunning
    ? activeStep?.label || 'Working on your request...'
    : `Used ${dedupedSteps.length} ${dedupedSteps.length === 1 ? 'tool' : 'tools'}${formattedTotal ? ` · ${formattedTotal}` : ''}`;

  return (
    <MotionConfig reducedMotion="user">
      <div className={cn('flex flex-col items-start gap-1.5', className)}>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex min-h-11 items-center text-left focus-visible:outline-none"
        >
          <span
            className={cn(
              'inline-flex items-center gap-2 rounded-full border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-3 py-1.5 text-xs font-medium text-[var(--c-textMuted)] transition-colors hover:border-[var(--c-borderStrong)] hover:text-[var(--c-text)]',
              expanded && 'border-[var(--c-borderStrong)] text-[var(--c-text)]',
            )}
          >
            {hasRunning ? (
              <span
                aria-hidden="true"
                className={cn(
                  'h-2 w-2 shrink-0 rounded-full bg-[var(--c-primary)]',
                  !reduceMotion && 'animate-pulse',
                )}
              />
            ) : (
              <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--c-textMuted)]" aria-hidden="true" />
            )}
            <span className="tt-tabular tabular-nums">{summaryText}</span>
            <motion.span
              animate={{ rotate: expanded ? 90 : 0 }}
              transition={reduceMotion ? { duration: 0 } : { duration: 0.16 }}
              className="inline-flex shrink-0 text-[var(--c-textMuted)]"
              aria-hidden="true"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </motion.span>
          </span>
        </button>

        <AnimatePresence initial={false}>
          {expanded && (
            <motion.div
              initial={reduceMotion ? { opacity: 1 } : { opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={reduceMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
              transition={reduceMotion ? { duration: 0 } : { duration: 0.18 }}
              className="w-full max-w-md overflow-hidden"
            >
              <ul className="space-y-1.5 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] px-3 py-2.5 text-xs">
                {dedupedSteps.map((step, index) => {
                  const stepDuration = formatDurationMs(step.durationMs);
                  return (
                    <li
                      key={`${step.step}-${step.toolName}-${index}`}
                      className="flex items-center justify-between gap-2 text-[var(--c-text)]"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {isLive && step.status === 'running' ? (
                          <Loader2
                            className={cn(
                              'h-3.5 w-3.5 shrink-0 text-[var(--c-primary)]',
                              !reduceMotion && 'animate-spin',
                            )}
                            aria-hidden="true"
                          />
                        ) : step.status === 'failed' ? (
                          <AlertCircle
                            className="h-3.5 w-3.5 shrink-0 text-[var(--c-danger-ink)]"
                            aria-hidden="true"
                          />
                        ) : (
                          <CheckCircle2
                            className="h-3.5 w-3.5 shrink-0 text-[var(--c-success-ink)]"
                            aria-hidden="true"
                          />
                        )}
                        <span className="truncate">{step.label}</span>
                      </span>
                      {stepDuration && (
                        <span className="tt-tabular shrink-0 tabular-nums text-[var(--c-textMuted)]">
                          {stepDuration}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}
