import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ExtractionTruncatedError, ServerError, ValidationError } from '../../common/errors';
import type { Maybe } from '../../common/types';
import { Unit } from '../../common/units';
import { ReceiptFlag, ReceiptLineFlag, type ParsedReceiptLine } from '../../entities/receipt/types';
import type { JsonChatCompletion, JsonChatCompletionRequest } from '../../ingest/extractor';
import { receiptParserServiceFactory } from './service';
import type { ParsedReceipt } from './types';

// The receipts in test/fixtures are slice 0's, redacted: card, membership, terminal and
// transaction identifiers zeroed, phone numbers and people's names removed; items, prices, tax
// letters, totals and dates as printed. The first Aldi receipt's reply is the one the spike
// recorded, with the descriptions corrected by hand. The other five replies are the model's own,
// unedited, including the rows it returned as entries of their own although they continue the
// item above. Every other receipt here is synthetic.
const fixture = (name: string) =>
  readFileSync(new URL(`../../../test/fixtures/receiptParser/${name}`, import.meta.url), 'utf8');
const ALDI_OCR_TEXT = fixture('aldi-2026-11-02.txt');
const ALDI_REPLY = fixture('aldi-2026-11-02.reply.json');

const KNOWN_STORES = [
  { id: 'merchant-costco', name: 'Costco' },
  { id: 'merchant-aldi', name: 'Aldi' },
  { id: 'merchant-food-lion', name: 'Food Lion' },
  { id: 'merchant-harris-teeter', name: 'Harris Teeter' },
];

const aldiLine = (
  itemNumber: string,
  printedText: string,
  description: string,
  price: number,
  taxFlag = 'FB',
): ParsedReceiptLine => ({
  itemNumber,
  printedText,
  description,
  quantity: 1,
  unitPrice: price,
  weight: null,
  weightUnit: null,
  lineTotal: price,
  discount: null,
  savings: null,
  taxFlag,
  flags: [],
});

const weighedAldiLine = (
  itemNumber: string,
  printedText: string,
  description: string,
  weight: number,
  unitPrice: number,
  lineTotal: number,
): ParsedReceiptLine => ({
  ...aldiLine(itemNumber, printedText, description, lineTotal),
  unitPrice,
  weight,
  weightUnit: Unit.POUND,
});

// Verified against the paper receipt: 31 items summing to the printed $78.72 subtotal, tax $1.99
// (0.58 at 7.25% on the two "E" items + 1.41 at 2% on the "B" ones), total $80.71.
const ALDI_EXPECTED: ParsedReceipt = {
  merchantId: 'merchant-aldi',
  storeName: 'Aldi',
  purchasedAt: new Date(2026, 10, 2, 11, 30),
  subtotal: 78.72,
  tax: 1.99,
  total: 80.71,
  printedItemCount: 31,
  flags: [],
  lines: [
    aldiLine('382719', 'Mixed Vegetables', 'Mixed Vegetables', 0.96),
    aldiLine('382719', 'Mixed Vegetables', 'Mixed Vegetables', 0.96),
    aldiLine('717662', 'Org Black Beans', 'Organic Black Beans', 0.95),
    aldiLine('717662', '0rg Black Beans', 'Organic Black Beans', 0.95),
    aldiLine('383071', 'Worcst/Steak Sauce', 'Worcestershire/Steak Sauce', 1.99),
    aldiLine('602413', 'Alani Energy', 'Alani Energy Drink', 2.65, 'FE'),
    aldiLine('201336', 'Crunchy Peanut Btr', 'Crunchy Peanut Butter', 1.59),
    aldiLine('343190', 'Redcd Sodium Broth', 'Reduced Sodium Broth', 1.25),
    aldiLine('664975', 'Inst Mashed Potato', 'Instant Mashed Potatoes', 1.85),
    aldiLine('385412', 'Seaweed Snacks', 'Seaweed Snacks', 1.99),
    aldiLine('401753', 'Lentils/Sp1it Peas', 'Lentils/Split Peas', 1.39),
    aldiLine('627731', 'GrassFed Bf Sticks', 'Grass-Fed Beef Sticks', 12.99),
    aldiLine('523308', 'Kett1e Variety Pok', 'Kettle Chips Variety Pack', 6.59),
    aldiLine('458716', 'Maple Brbn Ben S1d', 'Maple Bourbon Bacon Salad', 2.95),
    aldiLine('356538', 'Classic Coleslaw', 'Classic Coleslaw', 1.89),
    aldiLine('356435', 'Org AngelSweet Tom', 'Organic AngelSweet Tomatoes', 3.29),
    aldiLine('356570', 'Org Strawberries', 'Organic Strawberries', 4.25),
    aldiLine('356490', 'Bagged Avocados', 'Bagged Avocados', 3.15),
    aldiLine('356609', 'Red Onions', 'Red Onions', 1.95),
    aldiLine('341878', 'Yellow Onions', 'Yellow Onions', 1.89),
    aldiLine('356371', 'Garlic', 'Garlic', 1.19),
    weighedAldiLine('262770', 'Banana Organic LRW', 'Organic Bananas', 1.63, 0.58, 0.95),
    aldiLine('356419', 'Mangoes', 'Mangoes', 0.89),
    weighedAldiLine('356558', 'Envy Apples LRW', 'Envy Apples', 0.79, 1.69, 1.34),
    aldiLine('356475', 'Asparagus', 'Asparagus', 2.65),
    aldiLine('356487', 'Baby Bella', 'Baby Bella Mushrooms', 1.39),
    aldiLine('383250', 'Deli Sliced PepJac', 'Deli Sliced Pepper Jack Cheese', 1.45),
    aldiLine('381695', 'Sprouted Breads', 'Sprouted Bread', 3.59),
    aldiLine('382249', 'German Breads', 'German Bread', 2.69),
    aldiLine('384977', 'French Baguette', 'French Baguette', 1.75),
    aldiLine('366047', 'Green Tea 12pk', 'Green Tea 12 Pack', 5.35, 'FE'),
  ],
};

type WireLine = Record<string, unknown>;
type WireReply = Record<string, unknown> & { lines: WireLine[] };

/** A recorded reply, edited the way a model might have answered instead. */
function replyWith(reply: string, edit: (reply: WireReply) => void): string {
  const edited = JSON.parse(reply) as WireReply;
  edit(edited);
  return JSON.stringify(edited);
}

const aldiReplyWith = (edit: (reply: WireReply) => void) => replyWith(ALDI_REPLY, edit);

const wireLine = (over: WireLine = {}): WireLine => ({
  itemNumber: '100001',
  printedText: 'Test Item',
  description: 'Test item',
  quantity: 1,
  weight: null,
  weightUnit: null,
  unitPrice: 1.99,
  lineTotal: 1.99,
  discount: null,
  savings: null,
  taxFlag: 'FB',
  ...over,
});

/** A row the model returned as an entry of its own: no item number, and often no amount. */
const wireRow = (printedText: string, over: WireLine = {}): WireLine =>
  wireLine({
    itemNumber: null,
    printedText,
    description: null,
    quantity: null,
    unitPrice: null,
    lineTotal: null,
    taxFlag: null,
    ...over,
  });

const wireReply = (over: Partial<WireReply> = {}): string =>
  JSON.stringify({
    store: 'Aldi',
    purchasedAt: '2026-11-02T11:30',
    itemCount: null,
    subtotal: null,
    tax: null,
    total: null,
    lines: [wireLine()],
    ...over,
  });

function makeService(content: Maybe<string>, finishReason: Maybe<string> = 'stop') {
  const complete = vi.fn((_request: JsonChatCompletionRequest) =>
    Promise.resolve({ content, finishReason }),
  );
  const jsonChatCompletion: JsonChatCompletion = { complete };
  return { service: receiptParserServiceFactory({ jsonChatCompletion }), complete };
}

function parse(
  content: Maybe<string>,
  {
    finishReason = 'stop',
    ocrText = ALDI_OCR_TEXT,
  }: { finishReason?: Maybe<string>; ocrText?: string } = {},
) {
  return makeService(content, finishReason).service.parseReceiptText({
    ocrText,
    knownStores: KNOWN_STORES,
  });
}

/** A receipt from test/fixtures: its redacted OCR text and the model's reply to it. */
function parseFixture(name: string, edit?: (reply: WireReply) => void) {
  const reply = fixture(`${name}.reply.json`);
  return parse(edit ? replyWith(reply, edit) : reply, { ocrText: fixture(`${name}.txt`) });
}

/** One synthetic line through the parser, for the per-line checks. */
async function parseLine(over: WireLine) {
  const receipt = await parse(wireReply({ lines: [wireLine(over)] }));
  return receipt.lines[0];
}

describe('receiptParserService on the slice-0 Aldi receipt', () => {
  it('turns the recorded reply into the verified receipt', async () => {
    await expect(parse(ALDI_REPLY)).resolves.toEqual(ALDI_EXPECTED);
  });

  it('sends the OCR text as it is, and the known store names with the rules', async () => {
    const { service, complete } = makeService(ALDI_REPLY);

    await service.parseReceiptText({ ocrText: ALDI_OCR_TEXT, knownStores: KNOWN_STORES });

    const [request] = complete.mock.calls[0] ?? [];
    expect(request?.user).toBe(ALDI_OCR_TEXT);
    expect(request?.system).toContain(
      'Known stores: ["Costco","Aldi","Food Lion","Harris Teeter"]',
    );
    expect(request?.system).toContain('never merge them');
  });

  // Slice 0: a stray "2" beside the Mangoes row, read as a quantity. Its own arithmetic holds
  // (2 × 0.89 = 1.78), so only the subtotal can catch it.
  it('catches a doubled line with the subtotal check alone', async () => {
    const receipt = await parse(
      aldiReplyWith((reply) => {
        Object.assign(reply.lines[22] ?? {}, { quantity: 2, lineTotal: 1.78 });
      }),
    );

    expect(receipt.lines[22]).toMatchObject({ printedText: 'Mangoes', quantity: 2, flags: [] });
    expect(receipt.flags).toEqual([ReceiptFlag.SUBTOTAL_MISMATCH]);
  });

  // Slice 0's small OCR model read 0.96 as 0.95: one cent, and nothing else disagrees with it.
  it('catches a one-cent misread line total with the subtotal check', async () => {
    const receipt = await parse(
      aldiReplyWith((reply) => {
        Object.assign(reply.lines[0] ?? {}, { unitPrice: 0.95, lineTotal: 0.95 });
      }),
    );

    expect(receipt.flags).toEqual([ReceiptFlag.SUBTOTAL_MISMATCH]);
  });
});

// One line as the paper receipt prints it: a single item at its price, unless `over` says else.
const sold = (lineTotal: number, over: Partial<ParsedReceiptLine> = {}) => ({
  lineTotal,
  quantity: 1,
  unitPrice: lineTotal,
  weight: null,
  weightUnit: null,
  discount: null,
  savings: null,
  flags: [],
  ...over,
});

// Each expectation was read off the paper receipt, and every receipt below sums to its printed
// subtotal (or, with none printed, to its total less tax).
describe('receiptParserService on the slice-0 second pass', () => {
  it('folds the multi-buy rows of an Aldi receipt into the items above them', async () => {
    const receipt = await parseFixture('aldi-2026-11-30');

    expect(receipt).toMatchObject({
      merchantId: 'merchant-aldi',
      storeName: 'Aldi',
      purchasedAt: new Date(2026, 10, 30, 11, 44),
      subtotal: 97.02,
      tax: 1.94,
      total: 98.96,
      printedItemCount: 35,
      flags: [],
      lines: [
        ...[1.59, 0.85, 1.59, 0.85, 1.79, 1.65, 1.79, 1.99, 1.85, 3.25, 1.59, 2.49].map((price) =>
          sold(price),
        ),
        ...[1.49, 2.09, 1.15, 0.79, 2.95, 0.75, 2.39, 2.95, 2.99, 4.19, 0.89, 2.99].map((price) =>
          sold(price),
        ),
        sold(1.78, { itemNumber: '356419', printedText: 'Mangoes', quantity: 2, unitPrice: 0.89 }),
        sold(3.38, {
          itemNumber: '356596',
          printedText: 'Pomegranate',
          quantity: 2,
          unitPrice: 1.69,
        }),
        ...[1.85, 3.99, 6.25, 24.14, 3.49, 1.75, 3.49].map((price) => sold(price)),
      ],
    });
  });

  it('folds an Aldi weight row into its item, and drops an item count the photo cut off', async () => {
    const receipt = await parseFixture('aldi-2026-11-09');

    expect(receipt).toMatchObject({
      merchantId: 'merchant-aldi',
      purchasedAt: new Date(2026, 10, 9, 14, 40),
      subtotal: 85.25,
      tax: 2.24,
      total: 87.49,
      // The model answered 31; the count's digits are lost in a fold of the paper.
      printedItemCount: null,
      flags: [],
      lines: [
        ...[1.79, 1.35, 1.69, 1.79, 1.35, 1.79, 1.39, 1.39, 1.99, 3.49, 2.59, 8.29].map((price) =>
          sold(price),
        ),
        ...[3.79, 1.99, 1.59, 2.69, 3.19, 2.45, 2.69, 2.89, 0.95, 2.79, 2.65].map((price) =>
          sold(price),
        ),
        sold(2.84, {
          itemNumber: '356558',
          printedText: 'Envy Apples LRW',
          unitPrice: 1.69,
          weight: 1.68,
          weightUnit: Unit.POUND,
        }),
        ...[0.75, 5.99, 1.99, 6.39, 2.69, 1.69, 2.85, 3.49].map((price) => sold(price)),
      ],
    });
  });

  it('puts each Costco instant saving on the item whose number it prints', async () => {
    const receipt = await parseFixture('costco-2026-11-09');

    expect(receipt).toMatchObject({
      merchantId: 'merchant-costco',
      purchasedAt: new Date(2026, 10, 9, 18, 56),
      subtotal: 181.2,
      tax: 8.24,
      total: 189.44,
      printedItemCount: 10,
      flags: [],
      lines: [
        ...[20.99, 14.79, 11.99, 10.49, 16.99].map((price) => sold(price)),
        // OCR lost the item number's faded first digit; the saving prints it whole.
        sold(69.99, { itemNumber: '901863', discount: 20 }),
        ...[18.39, 13.79, 13.79].map((price) => sold(price)),
        sold(15.99, { itemNumber: '1930531', discount: 6 }),
      ],
    });
  });

  it('reads a Walmart receipt, a store it does not know, as printed', async () => {
    const receipt = await parseFixture('walmart-2026-11-08');

    expect(receipt).toMatchObject({
      merchantId: null,
      storeName: 'Walmart',
      purchasedAt: new Date(2026, 10, 8, 15, 57),
      subtotal: 180.72,
      tax: 12.95,
      total: 193.67,
      printedItemCount: 7,
      flags: [],
      lines: [34.92, 1.84, 3.97, 5.77, 2.94, 2.28, 129].map((price) => sold(price)),
    });
  });

  // Food Lion's prices are already net: the six of them sum to the two tax bases it prints. The
  // model subtracted its "You saved" notes as discounts, which code cannot tell from real ones.
  it('keeps a Food Lion receipt flagged when its savings notes come back as discounts', async () => {
    const receipt = await parseFixture('food-lion-undated');

    expect(receipt).toMatchObject({
      merchantId: 'merchant-food-lion',
      purchasedAt: null,
      printedItemCount: null,
      tax: 0.93,
      total: 24.18,
      flags: [ReceiptFlag.SUBTOTAL_MISMATCH],
    });
    expect(receipt.lines.map((line) => line.lineTotal)).toEqual([4.99, 5.49, 2.99, 1, 4.39, 4.39]);
  });

  describe('Food Lion with its notes as savings, as the prompt asks', () => {
    const FOOD_LION_SAVINGS = [null, 0.5, null, 0.79, 4.39, 4.39];
    const FOOD_LION_LINES = [4.99, 5.49, 2.99, 1, 4.39, 4.39].map((price, index) =>
      sold(price, { savings: FOOD_LION_SAVINGS[index] ?? null }),
    );
    const asPrinted = (reply: WireReply) => {
      reply.subtotal = null;
      for (const line of reply.lines) line.discount = null;
    };

    it('adds up with nothing flagged when each line carries its saving', async () => {
      const receipt = await parseFixture('food-lion-undated', (reply) => {
        asPrinted(reply);
        reply.lines.forEach((line, index) => {
          line.savings = FOOD_LION_SAVINGS[index];
        });
      });

      expect(receipt).toMatchObject({ subtotal: null, flags: [], lines: FOOD_LION_LINES });
    });

    it('folds each saving returned as an entry of its own onto the item just above it', async () => {
      const receipt = await parseFixture('food-lion-undated', (reply) => {
        asPrinted(reply);
        reply.lines = reply.lines.flatMap((line, index) => {
          const savings = FOOD_LION_SAVINGS[index];
          return savings
            ? [line, wireRow(`You saved   ${savings.toFixed(2)}`, { savings })]
            : [line];
        });
      });

      expect(receipt).toMatchObject({ flags: [], lines: FOOD_LION_LINES });
    });
  });
});

describe('the store', () => {
  it('lands on a known store whatever its case or spacing', async () => {
    for (const store of ['Aldi', 'ALDI', '  aldi ']) {
      const receipt = await parse(wireReply({ store }));
      expect(receipt).toMatchObject({ merchantId: 'merchant-aldi', storeName: 'Aldi' });
    }
    const spaced = await makeService(
      wireReply({ store: 'Harris  Teeter' }),
    ).service.parseReceiptText({
      ocrText: 'x',
      knownStores: [{ id: 'merchant-ht', name: 'Harris Teeter' }],
    });
    expect(spaced).toMatchObject({ merchantId: 'merchant-ht', storeName: 'Harris Teeter' });
  });

  it('names a store it does not know without inventing a merchant for it', async () => {
    const receipt = await parse(wireReply({ store: 'Walmart' }));
    expect(receipt).toMatchObject({ merchantId: null, storeName: 'Walmart' });
  });

  it('leaves the store empty when the receipt does not say', async () => {
    for (const store of [null, '', '   ']) {
      const receipt = await parse(wireReply({ store }));
      expect(receipt).toMatchObject({ merchantId: null, storeName: null });
    }
  });

  it('works with no known stores at all', async () => {
    const { service, complete } = makeService(wireReply({ store: 'Aldi' }));
    const receipt = await service.parseReceiptText({ ocrText: 'x', knownStores: [] });

    expect(receipt).toMatchObject({ merchantId: null, storeName: 'Aldi' });
    expect(complete.mock.calls[0]?.[0].system).toContain('Known stores: []');
  });
});

describe('the purchase date', () => {
  it('reads a printed date and time as local wall-clock time', async () => {
    const receipt = await parse(wireReply({ purchasedAt: '2026-11-02T23:59' }));
    expect(receipt.purchasedAt).toEqual(new Date(2026, 10, 2, 23, 59));
  });

  it('puts a date with no time at noon, so it stays on that day', async () => {
    const receipt = await parse(wireReply({ purchasedAt: '2026-11-02' }));
    expect(receipt.purchasedAt).toEqual(new Date(2026, 10, 2, 12, 0));
  });

  it('accepts a receipt with no date', async () => {
    await expect(parse(wireReply({ purchasedAt: null }))).resolves.toMatchObject({
      purchasedAt: null,
    });
  });

  it('rejects a date that is not on the calendar, or not in the asked-for form', async () => {
    for (const purchasedAt of ['2026-02-30', '2026-13-01', '2026-11-02T24:00', '11/02/26']) {
      await expect(parse(wireReply({ purchasedAt }))).rejects.toThrow(
        'LLM output failed validation',
      );
    }
  });
});

describe('quantity × unit price', () => {
  it('reads "2 @ 3.99" as a quantity of two', async () => {
    const line = await parseLine({ quantity: 2, unitPrice: 3.99, lineTotal: 7.98 });
    expect(line).toMatchObject({ quantity: 2, unitPrice: 3.99, lineTotal: 7.98, flags: [] });
  });

  it('defaults a missing quantity to one', async () => {
    const line = await parseLine({ quantity: null });
    expect(line).toMatchObject({ quantity: 1, flags: [] });
  });

  // 3 for $10 prints a unit price of 3.33: one cent short of the total, which is legitimate.
  it('allows exactly one cent either way', async () => {
    for (const lineTotal of [10.0, 9.98]) {
      const line = await parseLine({ quantity: 3, unitPrice: 3.33, lineTotal });
      expect(line?.flags).toEqual([]);
    }
  });

  it('flags two cents', async () => {
    for (const lineTotal of [10.01, 9.97]) {
      const line = await parseLine({ quantity: 3, unitPrice: 3.33, lineTotal });
      expect(line?.flags).toEqual([ReceiptLineFlag.LINE_TOTAL_MISMATCH]);
    }
  });

  // In floats, 3 × 0.29 = 0.8699999999999999 — a hair past one cent from 0.88.
  it('is not tipped over the boundary by float noise', async () => {
    const line = await parseLine({ quantity: 3, unitPrice: 0.29, lineTotal: 0.88 });
    expect(line?.flags).toEqual([]);
  });

  it('flags a single item whose unit price is not its total', async () => {
    const line = await parseLine({ unitPrice: 1.99, lineTotal: 2.99 });
    expect(line?.flags).toEqual([ReceiptLineFlag.LINE_TOTAL_MISMATCH]);
  });

  it('checks nothing when no unit price was read', async () => {
    const line = await parseLine({ quantity: 2, unitPrice: null, lineTotal: 5 });
    expect(line?.flags).toEqual([]);
  });
});

describe('weight × unit price', () => {
  const weighed = (weight: number, lineTotal: number, over: WireLine = {}) =>
    parseLine({ weight, weightUnit: 'LB', unitPrice: 1, lineTotal, ...over });

  it('attaches the weight in the unit printed', async () => {
    const line = await parseLine({ weight: 12, weightUnit: 'OZ', unitPrice: 0.25, lineTotal: 3 });
    expect(line).toMatchObject({ weight: 12, weightUnit: Unit.OUNCE, flags: [] });
  });

  it('allows a product up to one cent from the total', async () => {
    for (const weight of [1.009, 1.01, 0.99]) {
      expect((await weighed(weight, 1.0))?.flags).toEqual([]);
    }
  });

  it('flags a product just past one cent from the total', async () => {
    for (const weight of [1.0101, 1.011, 0.9899]) {
      expect((await weighed(weight, 1.0))?.flags).toEqual([ReceiptLineFlag.WEIGHT_TOTAL_MISMATCH]);
    }
  });

  it('flags a weight row attached to the wrong item', async () => {
    // The Envy Apples weight row (0.79 lb × 1.69/lb = 1.34) under the bananas' 0.95.
    const line = await parseLine({
      weight: 0.79,
      weightUnit: 'LB',
      unitPrice: 1.69,
      lineTotal: 0.95,
    });
    expect(line?.flags).toEqual([ReceiptLineFlag.WEIGHT_TOTAL_MISMATCH]);
  });

  it('checks the weight, not the quantity, on a weighed line', async () => {
    const line = await weighed(2.5, 2.5, { quantity: 3 });
    expect(line?.flags).toEqual([]);
  });

  // The live model does this on the Aldi receipt: quantity 1.63 beside weight 1.63.
  it('counts a weighed line as one, even when the model copies the weight into quantity', async () => {
    const line = await weighed(1.63, 1.63, { quantity: 1.63 });
    expect(line).toMatchObject({ quantity: 1, weight: 1.63, flags: [] });
  });
});

describe('discounts', () => {
  // A loyalty-savings row folded into its item: the line keeps its printed price, and the
  // subtotal is after the saving.
  it('keeps a folded discount beside the line total it came off', async () => {
    const receipt = await parse(
      wireReply({
        lines: [
          wireLine({ unitPrice: 4.99, lineTotal: 4.99, discount: 1.0 }),
          wireLine({ unitPrice: 2.5, lineTotal: 2.5 }),
        ],
        subtotal: 6.49,
        tax: 0.13,
        total: 6.62,
      }),
    );

    expect(receipt.lines[0]).toMatchObject({ lineTotal: 4.99, discount: 1, flags: [] });
    expect(receipt.flags).toEqual([]);
  });

  it('flags a subtotal that only adds up if the discount is ignored', async () => {
    const receipt = await parse(
      wireReply({
        lines: [wireLine({ unitPrice: 4.99, lineTotal: 4.99, discount: 1.0 })],
        subtotal: 4.99,
      }),
    );
    expect(receipt.flags).toEqual([ReceiptFlag.SUBTOTAL_MISMATCH]);
  });

  it('reads a zero discount as none', async () => {
    const line = await parseLine({ discount: 0 });
    expect(line?.discount).toBeNull();
  });

  it('rejects a negative discount', async () => {
    await expect(parse(wireReply({ lines: [wireLine({ discount: -1 })] }))).rejects.toThrow(
      'LLM output failed validation',
    );
  });
});

describe('rows that continue the item above', () => {
  const apples = wireLine({ itemNumber: '356558', unitPrice: 1.34, lineTotal: 1.34 });
  const grossAndTare = wireRow('(G) 0.801b-   (T) 0.011b');
  const weightRow = (over: WireLine = {}) =>
    wireRow('(N) 0.79 1b ×   1.69/1b', {
      quantity: 1,
      weight: 0.79,
      weightUnit: 'LB',
      unitPrice: 1.69,
      lineTotal: 1.34,
      ...over,
    });
  const weighedApples = { itemNumber: '356558', weight: 0.79, unitPrice: 1.69, lineTotal: 1.34 };

  it('folds a weight row into its item, looking past the gross and tare row', async () => {
    const receipt = await parse(
      wireReply({ lines: [apples, grossAndTare, weightRow()], subtotal: 1.34 }),
    );

    expect(receipt).toMatchObject({ flags: [], lines: [{ ...weighedApples, quantity: 1 }] });
  });

  it('folds a weight row with no total of its own', async () => {
    const receipt = await parse(wireReply({ lines: [apples, weightRow({ lineTotal: null })] }));
    expect(receipt.lines).toMatchObject([{ ...weighedApples, flags: [] }]);
  });

  it('counts a folded weight row as one item, whatever quantity the model gave it', async () => {
    const receipt = await parse(wireReply({ lines: [apples, weightRow({ quantity: 0.79 })] }));
    expect(receipt.lines).toMatchObject([{ quantity: 1, weight: 0.79 }]);
  });

  it('keeps a weight row a cent off the item above as a line of its own', async () => {
    const receipt = await parse(
      wireReply({ lines: [apples, weightRow({ lineTotal: 1.35 })], subtotal: 1.34 }),
    );

    expect(receipt.lines).toMatchObject([{ weight: null }, { itemNumber: null, weight: 0.79 }]);
    expect(receipt.flags).toEqual([ReceiptFlag.SUBTOTAL_MISMATCH]);
  });

  it('keeps a weighed item that prints its own number as an item', async () => {
    const receipt = await parse(
      wireReply({ lines: [apples, weightRow({ itemNumber: '262770', lineTotal: 1.34 })] }),
    );
    expect(receipt.lines).toHaveLength(2);
  });

  const mangoes = wireLine({ itemNumber: '356419', unitPrice: 1.78, lineTotal: 1.78 });
  const multiBuyRow = (over: WireLine = {}) =>
    wireRow('2@   0.89', { quantity: 2, unitPrice: 0.89, lineTotal: 1.78, ...over });

  it('folds a multi-buy printed on its own row into the item above', async () => {
    const receipt = await parse(wireReply({ lines: [mangoes, multiBuyRow()], subtotal: 1.78 }));

    expect(receipt).toMatchObject({
      flags: [],
      lines: [{ itemNumber: '356419', quantity: 2, unitPrice: 0.89, lineTotal: 1.78, flags: [] }],
    });
  });

  it('folds a multi-buy row with no total of its own', async () => {
    const receipt = await parse(wireReply({ lines: [mangoes, multiBuyRow({ lineTotal: null })] }));
    expect(receipt.lines).toMatchObject([{ quantity: 2, unitPrice: 0.89, lineTotal: 1.78 }]);
  });

  it('keeps a multi-buy row a cent off the item above as a line of its own', async () => {
    const receipt = await parse(wireReply({ lines: [mangoes, multiBuyRow({ lineTotal: 1.79 })] }));
    expect(receipt.lines).toMatchObject([{ quantity: 1 }, { quantity: 2, lineTotal: 1.79 }]);
  });

  it('does not take an item whose name has an @ in it for a multi-buy row', async () => {
    const receipt = await parse(
      wireReply({ lines: [mangoes, wireRow('Pick @ Home', { unitPrice: 1.78, lineTotal: 1.78 })] }),
    );
    expect(receipt.lines).toHaveLength(2);
  });
});

describe('discount rows', () => {
  // Costco's shape: the item, then a coupon row naming the item number after a slash.
  const item = (itemNumber: string, lineTotal: number) =>
    wireLine({ itemNumber, unitPrice: lineTotal, lineTotal });
  const discountRow = (itemNumber: Maybe<string>, discount: number) =>
    wireRow(`${discount.toFixed(2)}-A`, { itemNumber, discount });

  it('goes to the item whose number it prints, past the items between', async () => {
    const receipt = await parse(
      wireReply({
        lines: [
          item('1901863', 69.99),
          item('33997', 18.39),
          discountRow('0000399032/1901863', 20),
        ],
        subtotal: 68.38,
      }),
    );

    expect(receipt).toMatchObject({
      flags: [],
      lines: [
        { itemNumber: '1901863', discount: 20 },
        { itemNumber: '33997', discount: null },
      ],
    });
  });

  it('matches an item number that lost a leading digit, either side', async () => {
    for (const [itemNumber, reference] of [
      ['901863', '0000399032/1901863'],
      ['1901863', '0000399032 / 901863'],
    ] as const) {
      const receipt = await parse(
        wireReply({
          lines: [item(itemNumber, 69.99), item('33997', 18.39), discountRow(reference, 20)],
        }),
      );
      expect(receipt.lines.map((line) => line.discount)).toEqual([20, null]);
    }
  });

  it('reads the number from the printed text when the model left it there', async () => {
    const receipt = await parse(
      wireReply({
        lines: [
          item('1930531', 15.99),
          item('33997', 18.39),
          wireRow('0000399649 /1930531   6.00-E', { discount: 6 }),
        ],
      }),
    );
    expect(receipt.lines.map((line) => line.discount)).toEqual([6, null]);
  });

  it('goes to the item just above when the number it prints matches no item', async () => {
    const receipt = await parse(
      wireReply({
        lines: [
          item('1901863', 69.99),
          item('33997', 18.39),
          discountRow('0000399032/5550123', 20),
        ],
      }),
    );
    expect(receipt.lines.map((line) => line.discount)).toEqual([null, 20]);
  });

  it('goes to the item just above when it prints no number', async () => {
    const receipt = await parse(
      wireReply({ lines: [item('1901863', 69.99), item('33997', 18.39), discountRow(null, 1)] }),
    );
    expect(receipt.lines.map((line) => line.discount)).toEqual([null, 1]);
  });

  // A short number would end too many others by chance.
  it('needs four digits on each side to match by number', async () => {
    const fourDigits = await parse(
      wireReply({
        lines: [item('1863', 69.99), item('33997', 18.39), discountRow('/1901863', 20)],
      }),
    );
    expect(fourDigits.lines.map((line) => line.discount)).toEqual([20, null]);

    const threeDigits = await parse(
      wireReply({ lines: [item('863', 69.99), item('33997', 18.39), discountRow('/1901863', 20)] }),
    );
    expect(threeDigits.lines.map((line) => line.discount)).toEqual([null, 20]);

    const shortReference = await parse(
      wireReply({ lines: [item('1901863', 69.99), item('33997', 18.39), discountRow('/863', 20)] }),
    );
    expect(shortReference.lines.map((line) => line.discount)).toEqual([null, 20]);
  });

  it('adds a second discount on one item to the first, to the cent', async () => {
    const receipt = await parse(
      wireReply({
        lines: [item('100001', 4.99), discountRow(null, 0.5), discountRow(null, 0.79)],
        subtotal: 3.7,
      }),
    );

    expect(receipt.lines[0]?.discount).toBe(1.29);
    expect(receipt.flags).toEqual([]);
  });

  it('is left out with nothing above it to apply to, and the subtotal reports it', async () => {
    const receipt = await parse(
      wireReply({ lines: [discountRow(null, 1), item('100001', 4.99)], subtotal: 3.99 }),
    );

    expect(receipt.lines).toMatchObject([{ itemNumber: '100001', discount: null }]);
    expect(receipt.flags).toEqual([ReceiptFlag.SUBTOTAL_MISMATCH]);
  });
});

describe('savings', () => {
  // Food Lion's shape: the price printed is already what was paid, and the note says by how much.
  const tillamook = wireLine({
    printedText: 'TILLAMOOK LMTD ED 2',
    unitPrice: 5.49,
    lineTotal: 5.49,
  });

  it('keeps a "You saved" amount apart from the discount, and out of the arithmetic', async () => {
    const receipt = await parse(
      wireReply({
        lines: [{ ...tillamook, savings: 0.5 }],
        subtotal: 5.49,
        tax: 0.11,
        total: 5.6,
      }),
    );

    expect(receipt).toMatchObject({
      flags: [],
      lines: [{ lineTotal: 5.49, discount: null, savings: 0.5, flags: [] }],
    });
  });

  it('still subtracts a real discount on a line that also has savings', async () => {
    const receipt = await parse(
      wireReply({ lines: [{ ...tillamook, discount: 1, savings: 0.5 }], subtotal: 4.49 }),
    );
    expect(receipt).toMatchObject({ flags: [], lines: [{ discount: 1, savings: 0.5 }] });
  });

  it('folds a savings-only entry onto the item just above it', async () => {
    const receipt = await parse(
      wireReply({
        lines: [wireLine(), tillamook, wireRow('You saved   0.50', { savings: 0.5 })],
        subtotal: 7.48,
      }),
    );

    expect(receipt).toMatchObject({
      flags: [],
      lines: [{ savings: null }, { printedText: 'TILLAMOOK LMTD ED 2', savings: 0.5 }],
    });
  });

  it('reads a zero saving as none', async () => {
    const line = await parseLine({ savings: 0 });
    expect(line?.savings).toBeNull();
  });
});

describe('lines − discounts against the subtotal', () => {
  const twoLines = [
    wireLine({ unitPrice: 1.25, lineTotal: 1.25 }),
    wireLine({ unitPrice: 0.3, lineTotal: 0.3 }),
  ];

  it('passes when they match to the cent', async () => {
    const receipt = await parse(wireReply({ lines: twoLines, subtotal: 1.55 }));
    expect(receipt.flags).toEqual([]);
  });

  // No slack: the lines and the subtotal are both printed amounts, so no rounding sits between
  // them, and a one-cent gap is a misread.
  it('flags a one-cent gap either way', async () => {
    for (const subtotal of [1.54, 1.56]) {
      const receipt = await parse(wireReply({ lines: twoLines, subtotal }));
      expect(receipt.flags).toEqual([ReceiptFlag.SUBTOTAL_MISMATCH]);
    }
  });

  it('is not checked when no subtotal was read', async () => {
    const receipt = await parse(wireReply({ lines: twoLines, subtotal: null }));
    expect(receipt.flags).toEqual([]);
  });

  // 0.1 + 0.2 is 0.30000000000000004 in floats.
  it('adds without float noise', async () => {
    const receipt = await parse(
      wireReply({
        lines: [
          wireLine({ unitPrice: 0.1, lineTotal: 0.1 }),
          wireLine({ unitPrice: 0.2, lineTotal: 0.2 }),
        ],
        subtotal: 0.3,
      }),
    );
    expect(receipt.flags).toEqual([]);
  });
});

describe('subtotal + tax against the total', () => {
  const line = [wireLine({ unitPrice: 10, lineTotal: 10 })];

  it('passes when they match to the cent', async () => {
    const receipt = await parse(wireReply({ lines: line, subtotal: 10, tax: 0.73, total: 10.73 }));
    expect(receipt.flags).toEqual([]);
  });

  it('flags a one-cent gap either way', async () => {
    for (const total of [10.72, 10.74]) {
      const receipt = await parse(wireReply({ lines: line, subtotal: 10, tax: 0.73, total }));
      expect(receipt.flags).toEqual([ReceiptFlag.TOTAL_MISMATCH]);
    }
  });

  it('reads a missing tax as none', async () => {
    const untaxed = await parse(wireReply({ lines: line, subtotal: 10, tax: null, total: 10 }));
    expect(untaxed.flags).toEqual([]);
    const unread = await parse(wireReply({ lines: line, subtotal: 10, tax: null, total: 10.73 }));
    expect(unread.flags).toEqual([ReceiptFlag.TOTAL_MISMATCH]);
  });

  it('checks the lines against the total when no subtotal was read', async () => {
    const adds = await parse(wireReply({ lines: line, subtotal: null, tax: 0.73, total: 10.73 }));
    expect(adds.flags).toEqual([]);
    const short = await parse(wireReply({ lines: line, subtotal: null, tax: 0.73, total: 10.74 }));
    expect(short.flags).toEqual([ReceiptFlag.TOTAL_MISMATCH]);
  });

  it('is not checked when no total was read', async () => {
    const receipt = await parse(wireReply({ lines: line, subtotal: 10, tax: 5, total: null }));
    expect(receipt.flags).toEqual([]);
  });
});

describe('the printed item count', () => {
  const lines = [wireLine(), wireLine({ quantity: 2, unitPrice: 1.99, lineTotal: 3.98 })];
  const printing = (ocrText: string) => ({ ocrText });
  const countFrom = async (itemCount: number, ocrText: string) =>
    (await parse(wireReply({ lines, itemCount }), printing(ocrText))).printedItemCount;

  it('passes when it matches the lines, or their quantities', async () => {
    for (const itemCount of [2, 3]) {
      const receipt = await parse(
        wireReply({ lines, itemCount }),
        printing(`${String(itemCount)} ITEMS`),
      );
      expect(receipt).toMatchObject({ printedItemCount: itemCount, flags: [] });
    }
  });

  it('flags a count that matches neither', async () => {
    for (const itemCount of [1, 4, 0]) {
      const receipt = await parse(
        wireReply({ lines, itemCount }),
        printing(`${String(itemCount)} ITEMS`),
      );
      expect(receipt.flags).toEqual([ReceiptFlag.ITEM_COUNT_MISMATCH]);
    }
  });

  it('is not checked when the receipt prints no count', async () => {
    const receipt = await parse(wireReply({ lines, itemCount: null }), printing('3 ITEMS'));
    expect(receipt).toMatchObject({ printedItemCount: null, flags: [] });
  });

  // The model answered 31 for an Aldi receipt whose count was cut off below "ITEMS".
  it('drops a count whose digits are not printed beside ITEMS, and checks nothing', async () => {
    const receipt = await parse(
      wireReply({ lines, itemCount: 31 }),
      printing('TOTA   $87.49\nITEMS\ndit Card   $87.49'),
    );
    expect(receipt).toMatchObject({ printedItemCount: null, flags: [] });
  });

  it('reads a count printed after ITEMS on the same row, in any case', async () => {
    expect(await countFrom(10, 'TOTAL NUMBER OF ITEMS SOLD   10')).toBe(10);
    expect(await countFrom(10, 'Items   Sold: 10')).toBe(10);
    expect(await countFrom(7, '# ITEMS SOLD 7')).toBe(7);
    expect(await countFrom(1, '1 ITEM')).toBe(1);
  });

  it('looks up to 30 characters past ITEMS, and no further', async () => {
    expect(await countFrom(2, `ITEMS${' '.repeat(30)}2`)).toBe(2);
    expect(await countFrom(2, `ITEMS${' '.repeat(31)}2`)).toBeNull();
  });

  it('needs the whole number, on the same row', async () => {
    expect(await countFrom(2, '12 ITEMS')).toBeNull();
    expect(await countFrom(2, 'ITEMS SOLD 21')).toBeNull();
    expect(await countFrom(2, 'ITEMS SOLD 5 2')).toBeNull();
    expect(await countFrom(2, 'ITEMS\n2')).toBeNull();
  });

  it('rejects a count that is not a whole number', async () => {
    await expect(parse(wireReply({ itemCount: 2.5 }))).rejects.toThrow(
      'LLM output failed validation',
    );
  });
});

describe('a line with no readable total', () => {
  it('is left out, and the subtotal reports the gap', async () => {
    const receipt = await parse(
      wireReply({
        lines: [wireLine({ printedText: 'Faded', lineTotal: null }), wireLine()],
        subtotal: 3.98,
        itemCount: 2,
      }),
      { ocrText: 'Faded\n100001 Test Item   1.99 FB\nSUBTOTAL   3.98\n2 ITEMS' },
    );

    expect(receipt.lines.map((line) => line.printedText)).toEqual(['Test Item']);
    expect(receipt.flags).toEqual([ReceiptFlag.SUBTOTAL_MISMATCH, ReceiptFlag.ITEM_COUNT_MISMATCH]);
  });
});

describe('absent fields', () => {
  it('reads a missing or blank optional field as null', async () => {
    const line = await parseLine({ itemNumber: '', description: '  ', taxFlag: undefined });
    expect(line).toMatchObject({ itemNumber: null, description: null, taxFlag: null });
  });

  it('keeps the printed text exactly, OCR mistakes included', async () => {
    const line = await parseLine({ printedText: ' 0rg B1ack Beans ' });
    expect(line?.printedText).toBe('0rg B1ack Beans');
  });

  it('accepts a receipt with no lines', async () => {
    const receipt = await parse(wireReply({ lines: [] }));
    expect(receipt).toMatchObject({ lines: [], flags: [] });
  });
});

describe('an unusable reply', () => {
  it('refuses empty OCR text without asking the model', async () => {
    const { service, complete } = makeService(ALDI_REPLY);
    await expect(
      service.parseReceiptText({ ocrText: ' \n ', knownStores: KNOWN_STORES }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(complete).not.toHaveBeenCalled();
  });

  it('throws on an empty reply', async () => {
    for (const content of [null, '', '  ']) {
      await expect(parse(content)).rejects.toThrow('LLM returned an empty response');
    }
  });

  it('throws on a reply that is not JSON', async () => {
    await expect(parse('Here is the receipt: Aldi, 31 items')).rejects.toThrow(
      'LLM returned non-JSON output',
    );
  });

  it.each([
    ['no lines array', { lines: undefined }],
    ['lines that are not an array', { lines: 'none' }],
    ['an item number as a number', { lines: [wireLine({ itemNumber: 382719 })] }],
    ['a line with no printed text', { lines: [wireLine({ printedText: ' ' })] }],
    ['a total as a string', { total: '80.71' }],
    ['a weight unit it was not offered', { lines: [wireLine({ weight: 1, weightUnit: 'KG' })] }],
    ['a weight with no unit', { lines: [wireLine({ weight: 1.63, weightUnit: null })] }],
    ['a unit with no weight', { lines: [wireLine({ weight: null, weightUnit: 'LB' })] }],
    ['a zero quantity', { lines: [wireLine({ quantity: 0 })] }],
    ['a negative unit price', { lines: [wireLine({ unitPrice: -1 })] }],
    ['a negative saving', { lines: [wireLine({ savings: -0.5 })] }],
  ])('throws on %s', async (_case, over) => {
    const content = wireReply(over as Partial<WireReply>);
    await expect(parse(content)).rejects.toThrow('LLM output failed validation');
    await expect(parse(content)).rejects.toBeInstanceOf(ServerError);
  });

  it('reports a reply cut off at the output cap as truncation, not as bad JSON', async () => {
    await expect(
      parse(ALDI_REPLY.slice(0, 500), { finishReason: 'length' }),
    ).rejects.toBeInstanceOf(ExtractionTruncatedError);
  });

  it('reports truncation even when the cut-off reply happens to parse', async () => {
    await expect(parse(ALDI_REPLY, { finishReason: 'length' })).rejects.toBeInstanceOf(
      ExtractionTruncatedError,
    );
  });
});
