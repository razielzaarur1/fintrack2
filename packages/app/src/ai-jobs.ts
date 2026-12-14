/** Scheduled questions to Gemini. They run in the API: the worker cannot reach it. */
import { aiAudit, aiCoach } from './ai-service.ts';
import type { Job } from './scheduler.ts';
import { loadSettings } from './settings.ts';

export const aiJobs: Job[] = [
  {
    name: 'ai.audit', failureCounts: true,
    schedule: async (c) => `everyDays:${(await loadSettings(c.db, c.userId)).aiAudit.everyDays}@03:30`,
    run: async (c) => {
      const s = await loadSettings(c.db, c.userId);
      return s.ai.enabled && s.aiAudit.enabled ? aiAudit(c) : { skipped: 'disabled' };
    },
  },
  {
    name: 'ai.coach', schedule: 'monthly:1@09:15', failureCounts: true,
    run: async (c) => {
      const s = await loadSettings(c.db, c.userId);
      return s.ai.enabled && s.budgets.monthlyCoach ? aiCoach(c) : { skipped: 'disabled' };
    },
  },
];
