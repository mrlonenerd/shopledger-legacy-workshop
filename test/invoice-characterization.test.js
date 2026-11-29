const assert = require('node:assert/strict');
const { test } = require('node:test');
const app = require('../server');
const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');
const store = require('../lib/store');
const orderRoutes = require('../routes/orders');
const reportRoutes = require('../routes/reports');

function callRoute(router, method, path, req = {}) {
  const { route } = router.stack.find((layer) => (
    layer.route && layer.route.path === path && layer.route.methods[method]
  ));
  const response = { status: 200 };
  route.stack[0].handle(req, {
    status(code) {
      response.status = code;
      return this;
    },
    json(body) {
      response.body = JSON.parse(JSON.stringify(body));
    },
    send(body) {
      response.body = body;
    }
  });
  return response;
}

test('invoice uses the recorded charge, GST and discount to show the billed amounts', () => {
  const order = {
    items: [
      { name: 'Rice', hsn: '1006', price: 200, qty: 1 },
      { name: 'Ghee', hsn: '0405', price: 200, qty: 1 }
    ],
    coupon: 'SAVE10',
    subtotal: 400,
    discount: 40,
    tax: 30.6,
    total: 390.6
  };
  const { rows, ...figures } = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures, {
    subtotal: 400, discount: 40, tax: 30.6, cgst: 15.3, sgst: 15.3, total: 390.6,
    calculatedTotal: 390.6
  });
  assert.deepEqual(rows.map(({ gstPercent, lineTax }) => ({ gstPercent, lineTax })), [
    { gstPercent: 5, lineTax: 9 },
    { gstPercent: 12, lineTax: 21.6 }
  ]);
});

test('preview, saved charge, printable invoice and reconciliation agree', (t) => {
  const db = {
    products: [
      { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 500, stock: 10 },
      { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 1000, stock: 10 },
      { id: 3, name: 'Tea', sku: 'TEA', hsn: '0902', price: 1000, stock: 10 }
    ],
    orders: [],
    nextOrderId: 1001
  };
  t.mock.method(store, 'read', () => db);
  const write = t.mock.method(store, 'write', (saved) => assert.equal(saved, db));
  const request = {
    body: {
      items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }, { id: 3, qty: 1 }],
      coupon: ' save10 '
    }
  };

  const previewResponse = callRoute(reportRoutes, 'post', '/pricing/preview', request);
  assert.equal(previewResponse.status, 200);
  const preview = previewResponse.body;
  const { lines, ...totals } = preview.totals;
  assert.deepEqual(totals, {
    subtotal: 3000, discount: 150, taxable: 2850, tax: 332.5,
    cgst: 166.25, sgst: 166.25, total: 3182.5
  });
  assert.deepEqual(lines.map(({ gstPercent, discount, taxable, tax }) => (
    { gstPercent, discount, taxable, tax }
  )), [
    { gstPercent: 5, discount: 50, taxable: 950, tax: 47.5 },
    { gstPercent: 12, discount: 50, taxable: 950, tax: 114 },
    { gstPercent: 18, discount: 50, taxable: 950, tax: 171 }
  ]);

  const orderResponse = callRoute(orderRoutes, 'post', '/orders', request);
  assert.equal(orderResponse.status, 201);
  const order = orderResponse.body;
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual(db.orders, [order]);
  const { subtotal, discount, tax, total, coupon } = order;
  assert.deepEqual({ subtotal, discount, tax, total, coupon }, {
    subtotal: 3000, discount: 150, tax: 332.5, total: 3182.5, coupon: 'SAVE10'
  });

  const { rows, ...figures } = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures, {
    subtotal: 3000, discount: 150, tax: 332.5, cgst: 166.25, sgst: 166.25, total: 3182.5,
    calculatedTotal: 3182.5
  });
  assert.deepEqual(rows.map(({ hsn, gstPercent, lineTax }) => ({ hsn, gstPercent, lineTax })), [
    { hsn: '1006', gstPercent: 5, lineTax: 47.5 },
    { hsn: '0405', gstPercent: 12, lineTax: 114 },
    { hsn: '0902', gstPercent: 18, lineTax: 171 }
  ]);

  const printResponse = callRoute(app._router, 'get', '/orders/:id/invoice', { params: { id: '1001' } });
  assert.equal(printResponse.status, 200);
  const html = printResponse.body;
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">[^<]*332\.50<\/td>/);
  assert.match(html, /Invoice Total<\/td><td class="r">[^<]*3182\.50<\/td>/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  const reportResponse = callRoute(reportRoutes, 'get', '/reports/gst-reconciliation');
  assert.equal(reportResponse.status, 200);
  const report = reportResponse.body;
  assert.equal(report.rows.length, 1);
  const { date, ...row } = report.rows[0];
  assert.equal(date, order.date);
  assert.deepEqual({ ...report, rows: [row] }, {
    totalChecked: 1, mismatchCount: 0, totalDelta: 0,
    rows: [{
      orderId: 1001, customer: 'Walk-in', coupon: 'SAVE10', ledgerSubtotal: 3000,
      ledgerDiscount: 150, ledgerTax: 332.5, ledgerTotal: 3182.5,
      invoiceDiscount: 150, invoiceTax: 332.5, invoiceTotal: 3182.5, delta: 0, matched: true
    }]
  });
});

test('invoice uses checkout GST rules for stored decimal, zero and whole-percent overrides', () => {
  const items = [
    { name: 'Decimal override', price: 100, qty: 1, gstRate: 0.05 },
    { name: 'Zero override', price: 100, qty: 1, gstRate: 0 },
    { name: 'Whole percent override', price: 100, qty: 1, gstRate: 12 }
  ];
  const billed = pricing.computeTotals(items);
  const printed = invoice.computeInvoiceFigures({ items });
  assert.deepEqual(billed.lines.map((line) => line.tax), [5, 0, 12]);
  assert.deepEqual(printed.rows.map((row) => row.gstPercent), [5, 0, 12]);
  assert.deepEqual(printed.rows.map((row) => row.lineTax), [5, 0, 12]);
  assert.equal(billed.total, 317);
  assert.equal(printed.total, 317);
});

test('invoice GST sums rounded line taxes just as checkout does', () => {
  const items = [
    { name: 'First item', price: 0.03, qty: 1 },
    { name: 'Second item', price: 0.03, qty: 1 }
  ];
  const billed = pricing.computeTotals(items);
  const printed = invoice.computeInvoiceFigures({ items });
  assert.deepEqual(printed.rows.map((row) => row.lineTax), [0.01, 0.01]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [0.02, 0.01, 0.01, 0.08]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.02, 0.01, 0.01, 0.08]);
});

test('invoice normalizes and checks coupons when there is no recorded discount', () => {
  const items = [{ name: 'Item', price: 100, qty: 1 }];
  const cases = [
    { coupon: 'DIWALI20', billed: 118, invoiceDiscount: 0 },
    { coupon: 'FLAT50', billed: 118, invoiceDiscount: 0 },
    { coupon: ' welcome ', billed: 112.1, invoiceDiscount: 5 }
  ];
  for (const { coupon, billed, invoiceDiscount } of cases) {
    assert.equal(pricing.computeTotals(items, coupon).total, billed, coupon);
    const figures = invoice.computeInvoiceFigures({ items, coupon });
    assert.equal(figures.discount, invoiceDiscount, coupon);
    assert.equal(figures.total, billed, coupon);
  }
});

test('matching legacy order renders the invoice total without a reconciliation notice', () => {
  const order = {
    id: 42,
    items: [{ name: 'Legacy item', price: 100, qty: 2 }],
    subtotal: 200,
    discount: 0,
    tax: 36,
    total: 236
  };
  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.total, 236);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst], [36, 18, 18]);
  const html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">[^<]*236\.00<\/td>/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('reconciliation still flags historical order GST that differs from itemized GST', () => {
  const order = {
    id: 43,
    items: [{ name: 'Legacy rice', hsn: '1006', price: 100, qty: 1 }],
    subtotal: 100,
    discount: 0,
    tax: 18,
    total: 118
  };
  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.tax, 18);
  assert.equal(figures.total, 118);
  assert.equal(figures.rows[0].lineTax, 5);
  const report = reports.getGstReconciliation({ orders: [order] });
  assert.equal(report.mismatchCount, 1);
  const { ledgerTax, invoiceTax, matched } = report.rows[0];
  assert.deepEqual({ ledgerTax, invoiceTax, matched }, { ledgerTax: 18, invoiceTax: 5, matched: false });
});

test('invoice prints the saved charge and flags an independently calculated total discrepancy', () => {
  const order = {
    id: 44,
    items: [{ name: 'Item', price: 100, qty: 1 }],
    subtotal: 100,
    discount: 0,
    tax: 18,
    total: 117
  };
  const html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">[^<]*117\.00<\/td>/);
  assert.match(html, /Accountant Reconciliation Notice:[\s\S]*118\.00\) differs from Order Ledger recorded total \([^<]*117\.00\) by \+[^<]*1\.00\./);
  const report = reports.getGstReconciliation({ orders: [order] });
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 1);
  const { ledgerTotal, invoiceTotal, delta, matched } = report.rows[0];
  assert.deepEqual({ ledgerTotal, invoiceTotal, delta, matched }, {
    ledgerTotal: 117, invoiceTotal: 118, delta: 1, matched: false
  });
});

test('invoice flags a saved subtotal that makes the printed figures disagree', () => {
  const order = {
    id: 45,
    items: [{ name: 'Item', price: 100, qty: 1 }],
    subtotal: 90,
    discount: 0,
    tax: 18,
    total: 118
  };
  const html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">[^<]*118\.00<\/td>/);
  assert.match(html, /Accountant Reconciliation Notice:[\s\S]*108\.00\) differs from Order Ledger recorded total \([^<]*118\.00\) by -[^<]*10\.00\./);
  const report = reports.getGstReconciliation({ orders: [order] });
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.rows[0].delta, -10);
});

test('invoice and report flag an itemized GST discrepancy even when the totals agree', () => {
  const order = {
    id: 46,
    items: [{ name: 'Item', price: 100, qty: 1 }],
    subtotal: 105,
    discount: 0,
    tax: 13,
    total: 118
  };
  assert.match(invoice.render(order), /Accountant Reconciliation Notice:[\s\S]*Itemized GST \([^<]*18\.00\) differs from recorded GST \([^<]*13\.00\)/);
  const report = reports.getGstReconciliation({ orders: [order] });
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.rows[0].delta, 0);
});
