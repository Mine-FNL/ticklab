import { describe, it, expect, vi, afterEach } from 'vitest';
import type { SavedStrategy, Token } from '../types';
import type { BacktestResult } from '../lib/backtest';
import {
  toCSV,
  downloadCSV,
  exportStrategyToCSV,
  exportSimulationToCSV,
  exportBacktestToCSV,
  downloadJSON,
  exportStrategyPackage,
  generatePDFReportData,
  generateReportHTML,
  exportMultipleStrategies,
  copyStrategyToClipboard,
  formatBacktestCSV,
  downloadCSVContent,
} from '../lib/export';
import type { ExportFormat, PDFReportData } from '../lib/export';

const token0: Token = {
  chainId: 1,
  address: '0xt0',
  symbol: 'USDC',
  name: 'USD Coin',
  decimals: 18,
};

const token1: Token = {
  chainId: 1,
  address: '0xt1',
  symbol: 'WETH',
  name: 'Wrapped Ether',
  decimals: 18,
};

const strategy: SavedStrategy = {
  id: 'strat-1',
  name: 'Alpha LP',
  pool: {
    address: '0xpool',
    chainId: 1,
    token0,
    token1,
    fee: 3000,
  },
  depositAmount: '1000',
  depositToken: 'usd',
  lowerTick: 0,
  upperTick: 1,
  horizonDays: 30,
  rebalanceMode: 'periodic',
  gasCostGwei: 20,
  createdAt: '2030-01-01T00:00:00.000Z',
  simulation: {
    summary: {
      estimatedFeesMin: 1,
      estimatedFeesMax: 2,
      estimatedIL: -0.01,
      netReturnVsHODL: 0.02,
      timeInRange: 0.9,
    },
  },
  backtest: { id: 'bt-embedded' },
};

const secondStrategy: SavedStrategy = {
  ...strategy,
  id: 'strat-2',
  name: 'Beta',
  depositAmount: '250',
  lowerTick: -10,
  upperTick: 10,
  horizonDays: 7,
  rebalanceMode: 'none',
  gasCostGwei: 5,
  createdAt: '2030-02-02T00:00:00.000Z',
};

const simulation = {
  id: 'sim-1',
  results: {
    dailyData: [
      { date: '2030-01-01', price: 100, fees: 10.5, il: -0.01 },
      { date: '2030-01-02', price: 105.1234567, fees: '4.25', il: '-0.02' },
    ],
    estimatedFees: 14.75,
    estimatedIL: -0.03,
    totalReturn: '12.34',
    apr: 45.6,
  },
};

const backtest = {
  id: 'bt-1',
  results: {
    dailyData: [
      { date: '2030-01-01', price: 2000, fees: 1.5, il: -0.5, positionValue: 1000 },
      { date: '2030-01-02', price: 2010.5, fees: 2, il: -0.75, positionValue: 1010.25 },
    ],
    totalFees: 3.5,
    totalIL: -1.25,
    netReturn: 2.25,
    apr: 12.5,
    maxDrawdown: 5.25,
    sharpeRatio: 1.23456,
  },
};

function stubBrowser() {
  const blobs: Blob[] = [];
  const links: Array<{
    tag: string;
    href: string;
    download: string;
    style: Record<string, string>;
    click: ReturnType<typeof vi.fn>;
  }> = [];
  const appended: unknown[] = [];
  const removed: unknown[] = [];
  const createObjectURL = vi.fn((b: Blob) => {
    blobs.push(b);
    return `blob:mock-${blobs.length}`;
  });
  const revokeObjectURL = vi.fn();
  const body = {
    appendChild: vi.fn((el: unknown) => {
      appended.push(el);
      return el;
    }),
    removeChild: vi.fn((el: unknown) => {
      removed.push(el);
      return el;
    }),
  };
  const documentStub = {
    body,
    createElement: vi.fn((tag: string) => {
      const el = {
        tag,
        href: '',
        download: '',
        style: {} as Record<string, string>,
        click: vi.fn(),
      };
      links.push(el);
      return el;
    }),
  };
  vi.stubGlobal('document', documentStub);
  vi.stubGlobal('window', { URL: { createObjectURL, revokeObjectURL } });
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
  return { blobs, links, appended, removed, createObjectURL, revokeObjectURL, body, documentStub };
}

async function lastBlobText(env: ReturnType<typeof stubBrowser>): Promise<string> {
  return env.blobs[env.blobs.length - 1].text();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('toCSV', () => {
  it('returns an empty string for an empty array', () => {
    expect(toCSV([])).toBe('');
  });

  it('builds a header row from the first row keys and stringifies values', () => {
    expect(toCSV([{ name: 'Alice', age: 30, active: true }])).toBe(
      'name,age,active\nAlice,30,true'
    );
    expect(toCSV([{ a: 0, b: false, c: '' }])).toBe('a,b,c\n0,false,');
  });

  it('renders null, undefined and missing keys as empty fields', () => {
    expect(
      toCSV([
        { a: null, b: undefined as unknown as string, c: 1 },
        { a: 2, b: 3, c: 4, d: 5 },
      ])
    ).toBe('a,b,c\n,,1\n2,3,4');
    expect(toCSV([{ a: 1 }, { b: 2 }])).toBe('a\n1\n');
  });

  it('quotes and escapes commas, quotes and newlines', () => {
    const row = { a: 'x,y', b: 'he said "hi"', c: 'line1\nline2' };
    expect(toCSV([row])).toBe('a,b,c\n"x,y","he said ""hi""","line1\nline2"');
  });
});

describe('downloadCSV', () => {
  it('throws when called outside the browser', () => {
    expect(() => downloadCSV([{ a: 1 }], 'x')).toThrow(
      'downloadCSV must be called in browser context'
    );
  });

  it('creates a blob URL, clicks a hidden link and revokes the URL', async () => {
    const env = stubBrowser();
    downloadCSV([{ a: 1, b: 'x' }], 'report');

    expect(env.blobs).toHaveLength(1);
    expect(env.blobs[0].type).toBe('text/csv;charset=utf-8;');
    expect(await env.blobs[0].text()).toBe('a,b\n1,x');

    expect(env.links).toHaveLength(1);
    const link = env.links[0];
    expect(link.tag).toBe('a');
    expect(link.href).toBe('blob:mock-1');
    expect(link.download).toBe('report.csv');
    expect(link.style.visibility).toBe('hidden');
    expect(link.click).toHaveBeenCalledTimes(1);
    expect(env.body.appendChild).toHaveBeenCalledWith(link);
    expect(env.body.removeChild).toHaveBeenCalledWith(link);
    expect(env.createObjectURL).toHaveBeenCalledWith(env.blobs[0]);
    expect(env.revokeObjectURL).toHaveBeenCalledWith('blob:mock-1');
  });

  it('does not duplicate the .csv extension', () => {
    const env = stubBrowser();
    downloadCSV([{ a: 1 }], 'data.csv');
    expect(env.links[0].download).toBe('data.csv');
  });
});

describe('downloadJSON', () => {
  it('throws when called outside the browser', () => {
    expect(() => downloadJSON({ a: 1 }, 'x')).toThrow(
      'downloadJSON must be called in browser context'
    );
  });

  it('pretty-prints JSON by default and appends .json when missing', async () => {
    const env = stubBrowser();
    downloadJSON({ a: 1, b: [2] }, 'out');

    expect(env.blobs[0].type).toBe('application/json');
    expect(await lastBlobText(env)).toBe(
      '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}'
    );
    expect(env.links[0].download).toBe('out.json');
    expect(env.links[0].style.visibility).toBe('hidden');
    expect(env.links[0].click).toHaveBeenCalledTimes(1);
    expect(env.revokeObjectURL).toHaveBeenCalledWith('blob:mock-1');
  });

  it('emits compact JSON when pretty is false and keeps an existing extension', async () => {
    const env = stubBrowser();
    downloadJSON({ a: 1, b: [2] }, 'out.json', false);
    expect(await lastBlobText(env)).toBe('{"a":1,"b":[2]}');
    expect(env.links[0].download).toBe('out.json');
  });
});

describe('exportStrategyToCSV', () => {
  it('exports the strategy fields with equal decimals', async () => {
    const env = stubBrowser();
    exportStrategyToCSV(strategy);

    expect(env.links[0].download).toBe('strategy_strat-1.csv');
    expect(await lastBlobText(env)).toBe(
      [
        'Strategy ID,Name,Created At,Chain ID,Pool Address,Token 0,Token 1,Fee Tier,Deposit Amount,Deposit Token,Lower Tick,Upper Tick,Price Range Min,Price Range Max,Horizon (Days),Rebalance Mode,Gas Cost (Gwei)',
        'strat-1,Alpha LP,2030-01-01T00:00:00.000Z,1,0xpool,USDC,WETH,0.30%,1000,usd,0,1,1.000000,1.000100,30,periodic,20',
      ].join('\n')
    );
  });

  it('scales price range by token decimal difference and honours a custom filename', async () => {
    const env = stubBrowser();
    const diffStrategy: SavedStrategy = {
      ...strategy,
      pool: {
        ...strategy.pool,
        token0: { ...token0, decimals: 6 },
        token1: { ...token1, decimals: 18 },
      },
    };
    exportStrategyToCSV(diffStrategy, { filename: 'custom' });

    expect(env.links[0].download).toBe('custom.csv');
    const csv = await lastBlobText(env);
    const row = csv.split('\n')[1];
    expect(row).toContain(',1000000000000.000000,');
    expect(row).toContain(`,${(1.0001 ** 1 * 10 ** 12).toFixed(6)},`);
  });

  it('escapes names containing commas and quotes', async () => {
    const env = stubBrowser();
    exportStrategyToCSV({ ...strategy, name: 'LP, "v2"' });
    const csv = await lastBlobText(env);
    expect(csv.split('\n')[1]).toContain(',"LP, ""v2""",');
  });
});

describe('exportSimulationToCSV', () => {
  it('writes daily rows with cumulative fees plus a summary row', async () => {
    const env = stubBrowser();
    exportSimulationToCSV(simulation);

    expect(env.links[0].download).toBe('simulation_sim-1.csv');
    expect(await lastBlobText(env)).toBe(
      [
        'Day,Date,Price,Daily Fees,Daily IL,Cumulative Fees',
        '1,2030-01-01,100.000000,10.5,-0.01,10.500000',
        '2,2030-01-02,105.123457,4.25,-0.02,14.750000',
        'SUMMARY,,,14.75,-0.03,12.34',
      ].join('\n')
    );
  });

  it('honours a custom filename', () => {
    const env = stubBrowser();
    exportSimulationToCSV(simulation, { filename: 'sim.csv' });
    expect(env.links[0].download).toBe('sim.csv');
  });
});

describe('exportBacktestToCSV', () => {
  it('writes daily rows followed by metric summary rows', async () => {
    const env = stubBrowser();
    exportBacktestToCSV(backtest);

    expect(env.links[0].download).toBe('backtest_bt-1.csv');
    expect(await lastBlobText(env)).toBe(
      [
        'Day,Date,Price,Daily Fees,Daily IL,Position Value',
        '1,2030-01-01,2000.000000,1.5,-0.5,1000',
        '2,2030-01-02,2010.500000,2,-0.75,1010.25',
        ',,,,,',
        'METRICS,,,,,',
        'Total Fees,3.5,,,,',
        'Total IL,-1.25,,,,',
        'Net Return,2.25,,,,',
        'APR,12.50%,,,,',
        'Max Drawdown,5.25%,,,,',
        'Sharpe Ratio,1.2346,,,,',
      ].join('\n')
    );
  });

  it('defaults a missing sharpeRatio to 0.0000 and honours a custom filename', async () => {
    const env = stubBrowser();
    const noSharpe = {
      ...backtest,
      id: 'bt-2',
      results: { ...backtest.results, sharpeRatio: undefined },
    };
    exportBacktestToCSV(noSharpe, { filename: 'bt-export' });

    expect(env.links[0].download).toBe('bt-export.csv');
    expect(await lastBlobText(env)).toContain('Sharpe Ratio,0.0000,,,,');
  });
});

describe('exportStrategyPackage', () => {
  it('exports strategy, simulation and backtest with an ISO timestamp by default', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-05-06T07:08:09.000Z'));
    const env = stubBrowser();

    exportStrategyPackage(strategy);

    expect(env.links[0].download).toBe('strategy_package_strat-1.json');
    const parsed = JSON.parse(await lastBlobText(env));
    expect(parsed).toEqual({
      version: '1.0',
      exportedAt: '2030-05-06T07:08:09.000Z',
      strategy: {
        id: 'strat-1',
        name: 'Alpha LP',
        createdAt: '2030-01-01T00:00:00.000Z',
        pool: strategy.pool,
        depositAmount: '1000',
        depositToken: 'usd',
        lowerTick: 0,
        upperTick: 1,
        horizonDays: 30,
        rebalanceMode: 'periodic',
        gasCostGwei: 20,
      },
      simulation: strategy.simulation,
      backtest: strategy.backtest,
    });
  });

  it('omits simulation and backtest when include flags are false', async () => {
    const env = stubBrowser();
    exportStrategyPackage(strategy, {
      includeSimulation: false,
      includeBacktest: false,
      filename: 'pkg',
    });

    expect(env.links[0].download).toBe('pkg.json');
    const parsed = JSON.parse(await lastBlobText(env));
    expect(parsed).not.toHaveProperty('simulation');
    expect(parsed).not.toHaveProperty('backtest');
    expect(Object.keys(parsed)).toEqual(['version', 'exportedAt', 'strategy']);
  });
});

describe('generatePDFReportData', () => {
  it('returns the report structure with generatedAt ISO timestamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-05-06T07:08:09.000Z'));
    const data = generatePDFReportData(strategy);
    expect(Object.keys(data)).toEqual(['strategy', 'simulation', 'backtest', 'generatedAt']);
    expect(data.strategy).toBe(strategy);
    expect(data.simulation).toBeUndefined();
    expect(data.backtest).toBeUndefined();
    expect(data.generatedAt).toBe('2030-05-06T07:08:09.000Z');

    const full = generatePDFReportData(strategy, simulation, backtest);
    expect(full.simulation).toBe(simulation);
    expect(full.backtest).toBe(backtest);
  });
});

describe('generateReportHTML', () => {
  const generatedAt = '2030-05-06T07:08:09.000Z';

  function baseData(overrides: Partial<PDFReportData> = {}): PDFReportData {
    return {
      strategy,
      generatedAt,
      ...overrides,
    };
  }

  it('renders the strategy overview, price range and footer without optional sections', () => {
    const html = generateReportHTML(baseData());

    expect(html).toContain('<title>UniV3 Strategy Report - Alpha LP</title>');
    expect(html).toContain('<tr><td>Name</td><td>Alpha LP</td></tr>');
    expect(html).toContain('<tr><td>Pool</td><td>USDC/WETH (0.30%)</td></tr>');
    expect(html).toContain('<tr><td>Deposit Amount</td><td>1000 usd</td></tr>');
    expect(html).toContain('<tr><td>Price Range</td><td>1.000000 - 1.000100</td></tr>');
    expect(html).toContain('<tr><td>Horizon</td><td>30 days</td></tr>');
    expect(html).toContain('<tr><td>Rebalance Mode</td><td>periodic</td></tr>');
    expect(html).not.toContain('Simulation Results');
    expect(html).not.toContain('Backtest Results');
    expect(html).toContain(`Generated by Ticklab on ${new Date(generatedAt).toLocaleString()}`);
    expect(html).toContain('Disclaimer: This report is for informational purposes only');
  });

  it('falls back to Untitled when the strategy has no name', () => {
    const html = generateReportHTML(baseData({ strategy: { ...strategy, name: '' } }));
    expect(html).toContain('<title>UniV3 Strategy Report - Untitled</title>');
    expect(html).toContain('<tr><td>Name</td><td>Untitled</td></tr>');
  });

  it('scales price range by token decimal difference', () => {
    const html = generateReportHTML(
      baseData({
        strategy: {
          ...strategy,
          pool: {
            ...strategy.pool,
            token0: { ...token0, decimals: 6 },
            token1: { ...token1, decimals: 18 },
          },
        },
      })
    );
    const max = (1.0001 ** 1 * 10 ** 12).toFixed(6);
    expect(html).toContain(`<tr><td>Price Range</td><td>1000000000000.000000 - ${max}</td></tr>`);
  });

  it('renders a positive simulation section', () => {
    const html = generateReportHTML(baseData({ simulation }));
    expect(html).toContain('<h2>Simulation Results</h2>');
    expect(html).toContain('<div class="metric-value positive">+12.34</div>');
    expect(html).toContain('<div class="metric-value">45.60%</div>');
    expect(html).toContain('<div class="metric-value">14.75</div>');
    expect(html).not.toContain('Backtest Results');
  });

  it('renders a negative simulation section without a plus sign', () => {
    const negativeSimulation = {
      ...simulation,
      results: { ...simulation.results, totalReturn: -8.2 },
    };
    const html = generateReportHTML(baseData({ simulation: negativeSimulation }));
    expect(html).toContain('<div class="metric-value negative">-8.2</div>');
    expect(html).not.toContain('metric-value positive">+');
  });

  it('renders a positive backtest section and sharpe ratio', () => {
    const html = generateReportHTML(
      baseData({
        backtest: {
          id: 'b1',
          results: {
            ...backtest.results,
            netReturn: '5.5',
            sharpeRatio: 1.5,
          },
        },
      })
    );
    expect(html).toContain('<h2>Backtest Results</h2>');
    expect(html).toContain('<div class="metric-value positive">+5.5</div>');
    expect(html).toContain('<div class="metric-value">12.50%</div>');
    expect(html).toContain('<div class="metric-value">1.50</div>');
    expect(html).not.toContain('Simulation Results');
  });

  it('renders a negative backtest and defaults missing sharpe to 0.00', () => {
    const html = generateReportHTML(
      baseData({
        backtest: {
          id: 'b2',
          results: {
            ...backtest.results,
            netReturn: '-3.4',
            sharpeRatio: undefined,
          },
        },
      })
    );
    expect(html).toContain('<div class="metric-value negative">-3.4</div>');
    expect(html).toContain('<div class="metric-value">0.00</div>');
  });
});

describe('exportMultipleStrategies', () => {
  const strategies = [strategy, secondStrategy];

  it('exports CSV with the batch filename derived from the date', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-05-06T07:08:09.000Z'));
    const env = stubBrowser();

    exportMultipleStrategies(strategies, 'csv');

    expect(env.links[0].download).toBe('strategies_export_2030-05-06.csv');
    expect(await lastBlobText(env)).toBe(
      [
        'ID,Name,Created At,Chain,Pool,Fee Tier,Deposit Amount,Lower Tick,Upper Tick,Horizon,Rebalance',
        'strat-1,Alpha LP,2030-01-01T00:00:00.000Z,1,USDC/WETH,0.30%,1000,0,1,30,periodic',
        'strat-2,Beta,2030-02-02T00:00:00.000Z,1,USDC/WETH,0.30%,250,-10,10,7,none',
      ].join('\n')
    );
  });

  it('exports JSON by default with count and per-strategy params', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-05-06T07:08:09.000Z'));
    const env = stubBrowser();

    exportMultipleStrategies(strategies);

    expect(env.links[0].download).toBe('strategies_export_2030-05-06.json');
    const parsed = JSON.parse(await lastBlobText(env));
    expect(parsed).toEqual({
      exportedAt: '2030-05-06T07:08:09.000Z',
      count: 2,
      strategies: strategies.map((s) => ({
        id: s.id,
        name: s.name,
        createdAt: s.createdAt,
        pool: s.pool,
        params: {
          depositAmount: s.depositAmount,
          depositToken: s.depositToken,
          lowerTick: s.lowerTick,
          upperTick: s.upperTick,
          horizonDays: s.horizonDays,
          rebalanceMode: s.rebalanceMode,
          gasCostGwei: s.gasCostGwei,
        },
      })),
    });
    expect(Object.keys(parsed.strategies[0].params)).toEqual([
      'depositAmount',
      'depositToken',
      'lowerTick',
      'upperTick',
      'horizonDays',
      'rebalanceMode',
      'gasCostGwei',
    ]);
  });

  it('honours a custom filename for json export', () => {
    const env = stubBrowser();
    exportMultipleStrategies([strategy], 'json', { filename: 'batch' });
    expect(env.links[0].download).toBe('batch.json');
  });

  it('warns for the pdf format instead of downloading', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = stubBrowser();
    exportMultipleStrategies(strategies, 'pdf');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('jsPDF');
    expect(env.blobs).toHaveLength(0);
  });

  it('throws for an unsupported format', () => {
    stubBrowser();
    expect(() =>
      exportMultipleStrategies(strategies, 'xml' as unknown as ExportFormat)
    ).toThrow('Unsupported export format: xml');
  });
});

describe('copyStrategyToClipboard (export)', () => {
  it('copies a formatted text summary to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await copyStrategyToClipboard(strategy);

    expect(writeText).toHaveBeenCalledWith(
      [
        'UniV3 LP Strategy: Alpha LP',
        'Pool: USDC/WETH (0.30%)',
        'Deposit: 1000 usd',
        'Range: Ticks 0 to 1',
        'Horizon: 30 days',
        'Rebalance: periodic',
      ].join('\n')
    );
  });

  it('uses Untitled when the strategy name is empty', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await copyStrategyToClipboard({ ...strategy, name: '' });

    expect(writeText.mock.calls[0][0].split('\n')[0]).toBe('UniV3 LP Strategy: Untitled');
  });

  it('logs and throws a friendly error when clipboard write fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await expect(copyStrategyToClipboard(strategy)).rejects.toThrow(
      'Failed to copy strategy to clipboard'
    );
    expect(err).toHaveBeenCalledTimes(1);
  });
});

describe('formatBacktestCSV', () => {
  const result = {
    pool: '0xpool',
    startDate: new Date('2030-01-01T00:00:00.000Z'),
    endDate: new Date('2030-01-02T00:00:00.000Z'),
    lowerTick: 0,
    upperTick: 100,
    totalFees: 2.5,
    totalIL: -1,
    netReturn: 1.5,
    hodlReturn: 0.5,
    excessReturn: 1,
    rebalanceCount: 1,
    totalGasCost: 0,
    timeInRangePercent: 0.25,
    timeOutOfRangePercent: 0.75,
    dailyData: [
      {
        date: new Date('2030-01-01T00:00:00.000Z'),
        price: 2000.5,
        lpValue: 1000.25,
        hodlValue: 1000.5,
        feesCumulative: 1.25,
        ilCumulative: -0.5,
        netReturn: 0.75,
        inRange: true,
        rebalanced: false,
      },
      {
        date: new Date('2030-01-02T12:00:00.000Z'),
        price: 2001,
        lpValue: 1010.75,
        hodlValue: 1010,
        feesCumulative: 2.5,
        ilCumulative: -1,
        netReturn: 1.5,
        inRange: false,
        rebalanced: true,
      },
    ],
  } as unknown as BacktestResult;

  it('formats daily rows and summary metrics exactly', () => {
    expect(formatBacktestCSV(result)).toBe(
      [
        'Date,Price,LP Value,HODL Value,Fees Cumulative,IL Cumulative,Net Return %,In Range,Rebalanced',
        '2030-01-01,2000.500000,1000.25,1000.50,1.25,-0.50,0.75,Yes,No',
        '2030-01-02,2001.000000,1010.75,1010.00,2.50,-1.00,1.50,No,Yes',
        '',
        'Summary',
        'Total Fees,2.50',
        'Total IL,-1.00',
        'Net Return,1.50%',
        'HODL Return,0.50%',
        'Time In Range,25.0%',
        'Rebalances,1',
      ].join('\n')
    );
  });

  it('emits only headers and summary rows for an empty daily series', () => {
    const empty = { ...result, dailyData: [] } as unknown as BacktestResult;
    expect(formatBacktestCSV(empty)).toBe(
      [
        'Date,Price,LP Value,HODL Value,Fees Cumulative,IL Cumulative,Net Return %,In Range,Rebalanced',
        '',
        'Summary',
        'Total Fees,2.50',
        'Total IL,-1.00',
        'Net Return,1.50%',
        'HODL Return,0.50%',
        'Time In Range,25.0%',
        'Rebalances,1',
      ].join('\n')
    );
  });
});

describe('downloadCSVContent', () => {
  it('downloads raw CSV content with the filename verbatim', async () => {
    const env = stubBrowser();
    downloadCSVContent('a,b\n1,2', 'raw-export');

    expect(env.blobs).toHaveLength(1);
    expect(env.blobs[0].type).toBe('text/csv');
    expect(await lastBlobText(env)).toBe('a,b\n1,2');
    expect(env.links).toHaveLength(1);
    expect(env.links[0].href).toBe('blob:mock-1');
    expect(env.links[0].download).toBe('raw-export');
    expect(env.links[0].click).toHaveBeenCalledTimes(1);
    expect(env.revokeObjectURL).toHaveBeenCalledWith('blob:mock-1');
    expect(env.appended).toHaveLength(0);
  });
});
