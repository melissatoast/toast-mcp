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
const STORE_IDS = (process.env.TOAST_ANALYTICS_RESTAURANT_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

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
  return new Error(`Toast Analytics API error${status ? ` (HTTP ${status})` : ''}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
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
  const body: Record<string, any> = {
    startBusinessDate: String(startBusinessDate),
    endBusinessDate: String(endBusinessDate),
    ...extraBody,
  };
  // Never send both restaurantIds and excludedRestaurantIds (Toast returns 400 / blank data).
  if (STORE_IDS.length) body.restaurantIds = STORE_IDS;

  let requestGuid: string;
  try {
    const res = await axios.post(`${HOST}/era/v1/${kind}/${timeRange}`, body, {
      headers: auth,
      params: query,
      timeout: 30000,
    });
    const d = res.data as any;
    requestGuid = typeof d === 'string' ? d.replace(/"/g, '').trim() : d?.reportRequestGuid ?? d?.guid ?? '';
    if (!requestGuid) throw new Error(`No report request GUID in response: ${JSON.stringify(d)}`);
  } catch (e) {
    throw describeError(e);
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
        return { reportRequestGuid: requestGuid, rows: data };
      }
    } catch (e: any) {
      lastErr = e;
      const s = e?.response?.status;
      // Hard failures: stop polling.
      if (s === 400 || s === 401 || s === 403) throw describeError(e);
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
        'Toast Analytics API: aggregated sales metrics per restaurant for one business date or a date range ' +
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
        'Toast Analytics API: labor reporting per restaurant for one business date (or up to a week), grouped by JOB by default ' +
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
