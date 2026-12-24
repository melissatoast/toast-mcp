import axios from 'axios';
import { z } from 'zod';

/**
 * Toast Analytics API (ERA) tools.
 *
 * Uses its own credentials, separate from the standard API:
 *   TOAST_ANALYTICS_CLIENT_ID       (required)
 *   TOAST_ANALYTICS_CLIENT_SECRET   (required)
 *   TOAST_ANALYTICS_HOST            (optional, default https://ws-api.toasttab.com)
 *   TOAST_ANALYTICS_RESTAURANT_IDS  (optional, comma-separated restaurant GUIDs
 *                                    to include; leave empty for all locations)
 *
 * If the client ID/secret are not set, no analytics tools are registered.
 */

const HOST = (process.env.TOAST_ANALYTICS_HOST || 'https://ws-api.toasttab.com').replace(/\/+$/, '');
const CLIENT_ID = process.env.TOAST_ANALYTICS_CLIENT_ID;
const CLIENT_SECRET = process.env.TOAST_ANALYTICS_CLIENT_SECRET;
const GUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// Pull out anything that looks like a GUID, so stray quotes, spaces or line breaks
// in the Railway variable can't break the request.
const STORE_IDS = Array.from(new Set(((process.env.TOAST_ANALYTICS_RESTAURANT_IDS || '').match(GUID_RE) || []).map((g) => g.toLowerCase())));

let token = '';
let tokenExp = 0;

async function getToken(): Promise<string> {
  if (token && Date.now() < tokenExp - 300_000) return token;
  const res = await axios.post(
    `${HOST}/authentication/v1/authentication/login`,
    { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, userAccessType: 'TOAST_MACHINE_CLIENT' },
    { headers: { 'Content-Type': 'application/json' }, timeout: 30000 }
  );
  const raw = res.data as any;
  token = raw?.token?.accessToken ?? raw?.access_token ?? '';
  if (!token) throw new Error('Toast analytics authentication returned no access token');
  tokenExp = Date.now() + (raw?.token?.expiresIn ?? raw?.expires_in ?? 3600) * 1000;
  return token;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function describeError(e: any): Error {
  const status = e?.response?.status;
  const data = e?.response?.data;
  const msg = data?.message || data?.error || e?.message || 'Unknown error';
  const detail = data !== undefined && data !== '' ? ` | response: ${(typeof data === 'string' ? data : JSON.stringify(data)).slice(0, 1500)}` : '';
  const url = e?.config?.url ? ` | ${String(e.config.method || '').toUpperCase()} ${e.config.url}` : '';
  return new Error(`Toast Analytics API error${status ? ` (HTTP ${status})` : ''}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}${url}${detail}`);
}

/**
 * Create an ERA report request, then poll until the data is ready.
 * kind: 'metrics' (aggregated sales) or 'labor'.
 */
async function runReport(
  kind: 'metrics' | 'labor',
  timeRange: 'day' | 'week' | 'month',
  startBusinessDate: number,
  endBusinessDate: number,
  extraBody: Record<string, any> = {},
  query: Record<string, any> = {}
): Promise<any> {
  const auth = { Authorization: `Bearer ${await getToken()}`, 'Content-Type': 'application/json' };
  const base: Record<string, any> = {
    startBusinessDate: String(startBusinessDate),
    endBusinessDate: String(endBusinessDate),
    excludedRestaurantIds: [],
    ...extraBody,
  };
  // Never put GUIDs in both restaurantIds and excludedRestaurantIds (Toast returns 400 / blank data).
  if (STORE_IDS.length) base.restaurantIds = STORE_IDS;

  // Toast's docs are loose about which fields are accepted, so if the full body is
  // rejected with HTTP 400, retry a few simpler variants before giving up.
  const variants: Array<{ label: string; body: Record<string, any> }> = [{ label: 'full', body: base }];
  if (timeRange === 'day') {
    const { endBusinessDate: _e, ...noEnd } = base;
    variants.push({ label: 'no endBusinessDate', body: noEnd });
  }
  {
    const { excludedRestaurantIds: _x, ...noExcl } = base;
    variants.push({ label: 'no excludedRestaurantIds', body: noExcl });
  }
  {
    const numeric = { ...base, startBusinessDate: Number(startBusinessDate), endBusinessDate: Number(endBusinessDate) };
    variants.push({ label: 'numeric dates', body: numeric });
  }

  console.error(`[Toast MCP] analytics ${kind}/${timeRange} stores=${STORE_IDS.length}`);
  let requestGuid = '';
  let usedVariant = '';
  const failures: string[] = [];
  for (const v of variants) {
    try {
      const res = await axios.post(`${HOST}/era/v1/${kind}/${timeRange}`, v.body, {
        headers: auth,
        params: query,
        timeout: 30000,
      });
      const d = res.data as any;
      requestGuid = typeof d === 'string' ? d.replace(/"/g, '').trim() : d?.reportRequestGuid ?? d?.guid ?? '';
      if (!requestGuid) throw new Error(`No report request GUID in response: ${JSON.stringify(d)}`);
      usedVariant = v.label;
      break;
    } catch (e: any) {
      if (e?.response?.status !== 400) throw describeError(e);
      failures.push(`[${v.label}] body=${JSON.stringify(v.body)} -> ${describeError(e).message}`);
    }
  }
  if (!requestGuid) {
    throw new Error(`Toast rejected every request variant (store IDs configured: ${STORE_IDS.length}).\n` + failures.join('\n'));
  }

  // Poll for up to ~90 seconds. Toast does not document the "not ready" response,
  // so any non-2xx or empty body is treated as not ready yet.
  let lastErr: any;
  for (let i = 0; i < 30; i++) {
    await sleep(3000);
    try {
      const res = await axios.get(`${HOST}/era/v1/${kind}/${requestGuid}`, {
        headers: { Authorization: `Bearer ${await getToken()}` },
        params: { fetchRestaurantNames: true },
        timeout: 30000,
      });
      const data = res.data;
      if (Array.isArray(data) ? data.length > 0 : data && Object.keys(data).length > 0) {
        return { reportRequestGuid: requestGuid, requestVariant: usedVariant, rows: data };
      }
    } catch (e: any) {
      lastErr = e;
      const s = e?.response?.status;
      // Hard failures: stop polling.
      if (s === 400 || s === 401 || s === 403) {
        throw new Error(`Report ${requestGuid} was created (request format: ${usedVariant}) but fetching it failed: ${describeError(e).message}`);
      }
    }
  }
  throw new Error(
    `Toast analytics ${kind} report ${requestGuid} was not ready after 90 seconds` +
      (lastErr ? ` (last error: ${describeError(lastErr).message})` : '')
  );
}

const dateSchema = z.number().describe('Business date in YYYYMMDD format, e.g. 20261223');

export function registerAnalyticsTools() {
  if (!CLIENT_ID || !CLIENT_SECRET) {
    console.error('[Toast MCP] Analytics tools disabled (set TOAST_ANALYTICS_CLIENT_ID and TOAST_ANALYTICS_CLIENT_SECRET to enable)');
    return [];
  }
  const scope = STORE_IDS.length
    ? `Covers only the ${STORE_IDS.length} restaurants listed in TOAST_ANALYTICS_RESTAURANT_IDS (stores on the Standard API, e.g. The Study, are not included).`
    : 'Covers all restaurants in the management group that have Analytics API access.';

  return [
    {
      name: 'toast_analytics_sales',
      description:
        '[analytics v3] Toast Analytics API: aggregated sales metrics per restaurant for one business date or a date range ' +
        '(net/gross sales, guests, orders, discounts, voids, refunds, average order). Optional groupBy splits by ' +
        'REVENUE_CENTER, DINING_OPTION or ORDER_SOURCE (max two); hourly=true breaks a single day out by hour. ' +
        scope + ' Note: Toast analytics net sales may be defined differently from order-level calculations.',
      inputSchema: z.object({
        startBusinessDate: dateSchema,
        endBusinessDate: z.number().optional().describe('End business date YYYYMMDD (defaults to start date)'),
        groupBy: z.array(z.string()).optional().describe('e.g. ["REVENUE_CENTER"] or ["DINING_OPTION"]'),
        hourly: z.boolean().optional().describe('Single day only: aggregate by hour'),
      }),
      handler: async (args: { startBusinessDate: number; endBusinessDate?: number; groupBy?: string[]; hourly?: boolean }) => {
        const end = args.endBusinessDate ?? args.startBusinessDate;
        const days = Math.round(
          (Date.UTC(+String(end).slice(0, 4), +String(end).slice(4, 6) - 1, +String(end).slice(6, 8)) -
            Date.UTC(+String(args.startBusinessDate).slice(0, 4), +String(args.startBusinessDate).slice(4, 6) - 1, +String(args.startBusinessDate).slice(6, 8))) /
            86_400_000
        ) + 1;
        const range = days <= 1 ? 'day' : days <= 7 ? 'week' : 'month';
        if (days > 31) throw new Error('Date range too long: use 31 days or fewer.');
        const extra: Record<string, any> = {};
        if (args.groupBy?.length) extra.groupBy = args.groupBy;
        const query: Record<string, any> = {};
        if (args.hourly && range === 'day') query.aggregateBy = 'HOUR';
        return runReport('metrics', range, args.startBusinessDate, end, extra, query);
      },
    },
    {
      name: 'toast_analytics_labor',
      description:
        '[analytics v3] Toast Analytics API: labor reporting per restaurant for one business date (or up to a week), grouped by JOB by default ' +
        '(hours, overtime, labor cost by job/position). ' + scope,
      inputSchema: z.object({
        startBusinessDate: dateSchema,
        endBusinessDate: z.number().optional().describe('End business date YYYYMMDD (defaults to start date; max 7 days)'),
        groupBy: z.array(z.string()).optional().describe('Defaults to ["JOB"]'),
      }),
      handler: async (args: { startBusinessDate: number; endBusinessDate?: number; groupBy?: string[] }) => {
        const end = args.endBusinessDate ?? args.startBusinessDate;
        const range = end === args.startBusinessDate ? 'day' : 'week';
        return runReport('labor', range, args.startBusinessDate, end, { groupBy: args.groupBy?.length ? args.groupBy : ['JOB'] });
      },
    },
  ];
}
