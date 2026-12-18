// Copyright 2025 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import zlib from 'node:zlib';

import type {ParsedArguments} from '../config/mcp-options.js';
import {NetworkOverridesFormatter} from '../formatters/NetworkOverridesFormatter.js';
import type {InsightName, TraceResult} from '../processors/PerformanceTrace.js';
import {loadBrowser, zod} from '../third_party/index.js';
import {logger} from '../utils/logger.js';
import {
  listNetworkOverrides,
  reconcileNetworkOverrideManager,
} from '../NetworkOverrideManager.js';
import {
  markPerformanceTraceSetupComplete,
  ownsPerformanceTrace,
  PERFORMANCE_TRACE_GLOBAL_LOCK_BUSY_MESSAGE,
  PERFORMANCE_TRACE_OWNED_BY_ANOTHER_SESSION_MESSAGE,
  PERFORMANCE_TRACE_PAGE_CLOSING_MESSAGE,
  tryWithPerformanceTraceGlobalLock,
  withPerformanceTracePageLock,
  releasePerformanceTrace,
  stopOwnedPerformanceTrace,
  tryClaimPerformanceTrace,
  isPageClosing,
} from '../utils/PerformanceTraceRegistry.js';

import {ToolCategory} from './categories.js';
import {
  definePageTool,
  type Context,
  type Response,
  type ContextPage,
  type PageToolFactory,
} from './ToolDefinition.js';

const performanceToolsDisabledMessage =
  'Error: performance tools are disabled.';

const performanceTraceAlreadyRunningMessage =
  'Error: a performance trace is already running. Use performance_stop_trace to stop it. Only one trace can be running at any given time.';

const pageClosedDuringTraceSetup = new Error('Page closed during trace setup');
const performanceToolsDisabledDuringTraceSetup = new Error(
  'Performance tools disabled during trace setup',
);

const filePathSchema = zod
  .string()
  .optional()
  .describe(
    'The absolute file path, or a file path relative to the current working directory, to save the raw trace data. For example, trace.json.gz (compressed) or trace.json (uncompressed).',
  );

export const startTrace: PageToolFactory = definePageTool(() => ({
  name: 'performance_start_trace',
  description: `Start a performance trace on the target webpage. Use to find frontend performance issues, Core Web Vitals (LCP, INP, CLS), and improve page load speed.`,
  annotations: {
    category: ToolCategory.PERFORMANCE,
    readOnlyHint: false,
  },
  schema: {
    reload: zod
      .boolean()
      .default(true)
      .describe(
        'Determines if, once tracing has started, the target page should be automatically reloaded. Navigate the page to the right URL using the navigate_page tool BEFORE starting the trace if reload or autoStop is set to true.',
      ),
    autoStop: zod
      .boolean()
      .default(true)
      .describe(
        'Determines if the trace recording should be automatically stopped.',
      ),
    ignoreCache: zod
      .boolean()
      .optional()
      .describe(
        'Whether to bypass the HTTP cache when reloading the page, to measure a cold page load. Only applies if reload is true.',
      ),
    filePath: filePathSchema,
  },
  blockedByDialog: true,
  concurrency: 'exclusive',
  verifyFilesSchema: {
    filePath: true,
  },
  handler: async (request, response, context) => {
    const page = request.page;
    const pptrPage = page.pptrPage;
    const started = await withPerformanceTracePageLock(pptrPage, async () => {
      if (page.isClosed() || isPageClosing(pptrPage)) {
        response.appendResponseLine(PERFORMANCE_TRACE_PAGE_CLOSING_MESSAGE);
        return false;
      }
      if (!context.isPerformanceTraceEnabled()) {
        response.appendResponseLine(performanceToolsDisabledMessage);
        return false;
      }
      if (context.isRunningPerformanceTrace()) {
        response.appendResponseLine(performanceTraceAlreadyRunningMessage);
        return false;
      }

      const traceClaim = tryWithPerformanceTraceGlobalLock(() =>
        tryClaimPerformanceTrace(pptrPage, page, {setupPending: true}),
      );
      if (!traceClaim.acquired) {
        response.appendResponseLine(PERFORMANCE_TRACE_GLOBAL_LOCK_BUSY_MESSAGE);
        return false;
      }
      if (!traceClaim.value) {
        response.appendResponseLine(performanceTraceAlreadyRunningMessage);
        return false;
      }

      const networkOverrides = listNetworkOverrides(pptrPage);
      const {warning} = new NetworkOverridesFormatter(
        networkOverrides,
      ).toJSON();
      if (warning) {
        response.appendResponseLine(warning);
      }

      let traceStartedByThisCall = false;
      let cacheDisabled = false;
      let blankPageNavigated = false;
      const pageUrlForTracing = pptrPage.url();
      const ensureTraceSetupCanContinue = (): void => {
        if (page.isClosed()) {
          throw pageClosedDuringTraceSetup;
        }
        if (!context.isPerformanceTraceEnabled()) {
          throw performanceToolsDisabledDuringTraceSetup;
        }
      };
      try {
        page.setIsRunningPerformanceTrace(true);
        if (request.params.reload) {
          // Before starting the recording, navigate to about:blank to clear out any state.
          // We use `load` because `networkidle0` is known to be flaky for about:blank in Puppeteer.
          ensureTraceSetupCanContinue();
          await pptrPage.goto('about:blank', {
            waitUntil: 'load',
          });
          blankPageNavigated = true;
          ensureTraceSetupCanContinue();
        }

        const {DevTools} = await loadBrowser();
        const categories = [
          '-*',
          ...DevTools.TracingDefaultCategories,
          // These categories are optional in DevTools, but enabled by default in the DevTools UI, so we enable them here too.
          ...DevTools.TracingOptionalCategories.JsSampling,
          ...DevTools.TracingOptionalCategories.Screenshot,
        ];
        ensureTraceSetupCanContinue();
        await pptrPage.tracing.start({
          categories,
          bufferSize: 1200 * 1000,
        });
        traceStartedByThisCall = true;
        ensureTraceSetupCanContinue();

        if (request.params.reload) {
          const ignoreCache =
            (request.params.ignoreCache ?? false) &&
            networkOverrides.length === 0;
          try {
            if (ignoreCache) {
              // Disable the HTTP cache so that the main document and all
              // subresources are fetched from the network, like a hard reload.
              ensureTraceSetupCanContinue();
              await pptrPage.setCacheEnabled(false);
              cacheDisabled = true;
            }
            ensureTraceSetupCanContinue();
            await pptrPage.goto(pageUrlForTracing, {
              waitUntil: ['load'],
            });
            ensureTraceSetupCanContinue();
          } finally {
            if (cacheDisabled) {
              await pptrPage.setCacheEnabled(true);
              cacheDisabled = false;
            }
          }
        }

        ensureTraceSetupCanContinue();
        markPerformanceTraceSetupComplete(pptrPage, page);
        return true;
      } catch (error) {
        markPerformanceTraceSetupComplete(pptrPage, page);
        // Only stop a trace that this call successfully started and still owns.
        // A failed start on a shared Puppeteer Page must not stop another session's trace.
        if (traceStartedByThisCall && ownsPerformanceTrace(pptrPage, page)) {
          try {
            await stopOwnedPerformanceTrace(pptrPage, page, () =>
              pptrPage.tracing.stop(),
            );
          } catch {
            // Tracing may already have stopped; ignore cleanup errors.
          }
        }
        try {
          page.setIsRunningPerformanceTrace(false);
        } finally {
          try {
            if (
              error === performanceToolsDisabledDuringTraceSetup &&
              blankPageNavigated &&
              !page.isClosed() &&
              pptrPage.url() !== pageUrlForTracing
            ) {
              try {
                await pptrPage.goto(pageUrlForTracing, {
                  waitUntil: ['load'],
                });
              } catch (restoreError) {
                logger?.(
                  'Failed to restore page URL after performance trace setup was canceled: %s',
                  restoreError,
                );
              }
            }
          } finally {
            releasePerformanceTrace(pptrPage, page);
            try {
              await reconcileNetworkOverrideManager(pptrPage);
            } catch (reconcileError) {
              logger?.(
                'Failed to reconcile network mocks after trace setup failed',
                reconcileError,
              );
            }
          }
        }
        if (error === pageClosedDuringTraceSetup) {
          response.appendResponseLine(PERFORMANCE_TRACE_PAGE_CLOSING_MESSAGE);
          return false;
        }
        if (error === performanceToolsDisabledDuringTraceSetup) {
          response.appendResponseLine(performanceToolsDisabledMessage);
          return false;
        }
        throw error;
      } finally {
        markPerformanceTraceSetupComplete(pptrPage, page);
      }
    });

    if (!started || page.isClosed() || !ownsPerformanceTrace(pptrPage, page)) {
      return;
    }

    if (request.params.autoStop) {
      await new Promise(resolve => setTimeout(resolve, 5_000));
      if (page.isClosed() || !ownsPerformanceTrace(pptrPage, page)) {
        return;
      }
      await withPerformanceTracePageLock(pptrPage, async () => {
        if (!page.isClosed() && ownsPerformanceTrace(pptrPage, page)) {
          await stopTracingAndAppendOutput(
            page,
            response,
            context,
            request.params.filePath,
          );
        }
      });
    } else {
      response.appendResponseLine(
        `The performance trace is being recorded. Use performance_stop_trace to stop it.`,
      );
    }
  },
}));

export const stopTrace: PageToolFactory = definePageTool(
  (args: ParsedArguments) => ({
    name: 'performance_stop_trace',
    description:
      'Stop the active performance trace recording on the target webpage.',
    annotations: {
      category: ToolCategory.PERFORMANCE,
      readOnlyHint: false,
    },
    schema: {
      filePath: filePathSchema,
    },
    blockedByDialog: true,
    concurrency: 'exclusive',
    verifyFilesSchema: {
      filePath: true,
    },
    handler: async (request, response, context) => {
      const page = request.page;
      await withPerformanceTracePageLock(page.pptrPage, async () => {
        if (!context.isRunningPerformanceTrace()) {
          response.appendResponseLine(
            'Error: no active performance trace recording to stop.',
          );
          return;
        }
        if (!page.isRunningPerformanceTrace()) {
          const tracedPage = context
            .getPages()
            .find(p => p.isRunningPerformanceTrace());
          const pageHint = tracedPage ? ` on page ${tracedPage.id}` : '';
          const actionHint = tracedPage
            ? args.pageIdRouting
              ? `Pass pageId: ${tracedPage.id} to performance_stop_trace to stop it.`
              : `Select page ${tracedPage.id} with select_page first, then call performance_stop_trace.`
            : 'Select the page that started the trace and try again.';
          response.appendResponseLine(
            `Error: the active performance trace is running${pageHint}, not on page ${page.id}. ${actionHint}`,
          );
          return;
        }
        if (!ownsPerformanceTrace(page.pptrPage, page)) {
          response.appendResponseLine(
            PERFORMANCE_TRACE_OWNED_BY_ANOTHER_SESSION_MESSAGE,
          );
          return;
        }
        const {warning} = new NetworkOverridesFormatter(
          listNetworkOverrides(page.pptrPage),
        ).toJSON();
        if (warning) {
          response.appendResponseLine(warning);
        }
        await stopTracingAndAppendOutput(
          page,
          response,
          context,
          request.params.filePath,
        );
      });
    },
  }),
);

export const analyzeInsight: PageToolFactory = definePageTool(() => ({
  name: 'performance_analyze_insight',
  description:
    'Provides more detailed information on a specific Performance Insight of an insight set that was highlighted in the results of a trace recording.',
  annotations: {
    category: ToolCategory.PERFORMANCE,
    readOnlyHint: true,
  },
  schema: {
    insightSetId: zod
      .string()
      .describe(
        'The id for the specific insight set. Only use the ids given in the "Available insight sets" list.',
      ),
    insightName: zod
      .string()
      .describe(
        'The name of the Insight you want more information on. For example: "DocumentLatency" or "LCPBreakdown"',
      ),
  },
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const lastRecording = context.recordedTraces().at(-1);
    if (!lastRecording) {
      response.appendResponseLine(
        'No recorded traces found. Record a performance trace so you have Insights to analyze.',
      );
      return;
    }

    response.attachTraceInsight(
      lastRecording,
      request.params.insightSetId,
      request.params.insightName as InsightName,
    );
  },
}));

export const analyzeCustomTrack: PageToolFactory = definePageTool(() => ({
  name: 'performance_analyze_custom_track',
  description:
    'Analyzes a custom extensibility track (from console.timeStamp or performance.measure) in the most recently recorded performance trace, returning top entry inclusive durations and paginated individual entries. Applies only to custom tracks listed under "# Custom tracks" in the trace summary, not built-in tracks such as Main, Network, or Frames.',
  annotations: {
    category: ToolCategory.PERFORMANCE,
    readOnlyHint: true,
  },
  schema: {
    trackName: zod
      .string()
      .min(1)
      .describe(
        'Name of the custom track to inspect, as shown in the trace summary.',
      ),
    trackGroup: zod
      .string()
      .min(1)
      .optional()
      .describe(
        'Optional track group name to disambiguate tracks with the same name.',
      ),
    min: zod
      .number()
      .optional()
      .describe(
        'Optional start time in absolute trace-clock microseconds from Trace bounds.',
      ),
    max: zod
      .number()
      .optional()
      .describe(
        'Optional end time in absolute trace-clock microseconds from Trace bounds.',
      ),
    pageSize: zod
      .number()
      .int()
      .min(1)
      .max(500)
      .default(50)
      .describe(
        'Maximum number of entries to return per page (1-500). Defaults to 50.',
      ),
    pageIdx: zod
      .number()
      .int()
      .nonnegative()
      .default(0)
      .describe('Zero-based page index of entries to return. Defaults to 0.'),
  },
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const lastRecording = context.recordedTraces().at(-1);
    if (!lastRecording) {
      response.appendResponseLine(
        'No recorded traces found. Record a performance trace first with performance_start_trace.',
      );
      return;
    }

    response.attachTraceCustomTrack(lastRecording, request.params);
  },
}));

async function stopTracingAndAppendOutput(
  page: ContextPage,
  response: Response,
  context: Context,
  filePath?: string,
): Promise<void> {
  try {
    const pptrPage = page.pptrPage;
    const traceEventsBuffer = await stopOwnedPerformanceTrace(
      pptrPage,
      page,
      () => pptrPage.tracing.stop(),
    );
    if (filePath && traceEventsBuffer) {
      let dataToWrite: Uint8Array = traceEventsBuffer;
      if (filePath.endsWith('.gz')) {
        dataToWrite = await new Promise((resolve, reject) => {
          zlib.gzip(traceEventsBuffer, (error, result) => {
            if (error) {
              reject(error);
            } else {
              resolve(result);
            }
          });
        });
      }
      const file = await context.saveFile(
        dataToWrite,
        filePath,
        filePath.endsWith('.gz') ? '.gz' : '.json',
      );
      response.appendResponseLine(
        `The raw trace data was saved to ${file.filename}.`,
      );
    }
    const {parseRawTraceBuffer, traceResultIsSuccess} =
      await import('../processors/PerformanceTrace.js');
    const result = await parseRawTraceBuffer(traceEventsBuffer, {
      cpuThrottling: page.cpuThrottlingRate,
      networkThrottling: page.networkConditions ?? undefined,
    });
    response.appendResponseLine('The performance trace has been stopped.');
    if (traceResultIsSuccess(result)) {
      if (context.isCruxEnabled()) {
        await populateCruxData(result);
      }
      context.storeTraceRecording(result);
      response.attachTraceSummary(result);
    } else {
      throw new Error(
        `There was an unexpected error parsing the trace: ${result.error}`,
      );
    }
  } finally {
    try {
      page.setIsRunningPerformanceTrace(false);
    } finally {
      releasePerformanceTrace(page.pptrPage, page);
      try {
        await reconcileNetworkOverrideManager(page.pptrPage);
      } catch (error) {
        logger?.('Failed to reconcile network mocks after trace stop', error);
      }
    }
  }
}

/** We tell CrUXManager to fetch data so it's available when DevTools.PerformanceTraceFormatter is invoked */
async function populateCruxData(result: TraceResult): Promise<void> {
  logger?.('populateCruxData called');
  const {DevTools} = await loadBrowser();
  const cruxManager = DevTools.CrUXManager.CrUXManager.instance();
  // go/jtfbx. Yes, we're aware this API key is public. ;)
  cruxManager.setEndpointForTesting(
    'https://chromeuxreport.googleapis.com/v1/records:queryRecord?key=AIzaSyBn5gimNjhiEyA_euicSKko6IlD3HdgUfk',
  );
  const cruxSetting =
    DevTools.Common.Settings.Settings.instance().createSetting('field-data', {
      enabled: true,
    });
  cruxSetting.set({enabled: true});

  // Gather URLs to fetch CrUX data for
  const urls = [...(result.parsedTrace.insights?.values() ?? [])].map(c =>
    c.url.toString(),
  );
  urls.push(result.parsedTrace.data.Meta.mainFrameURL);
  const urlSet = new Set(urls);

  if (urlSet.size === 0) {
    logger?.('No URLs found for CrUX data');
    return;
  }

  logger?.(
    `Fetching CrUX data for ${urlSet.size} URLs: ${Array.from(urlSet).join(', ')}`,
  );
  const cruxData = await Promise.all(
    Array.from(urlSet).map(async url => {
      const data = await cruxManager.getFieldDataForPage(url);
      logger?.(`CrUX data for ${url}: ${data ? 'found' : 'not found'}`);
      return data;
    }),
  );

  result.parsedTrace.metadata.cruxFieldData = cruxData;
}
