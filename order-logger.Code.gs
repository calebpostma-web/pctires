// ─────────────────────────────────────────────────
//  PC Tires — Google Sheets Order Logger
//  This is the sheet's Code.gs (deployed as a Web App).
//  After editing, redeploy: Deploy → Manage deployments →
//  (pencil/Edit) → Version: New version → Deploy.
//  The /exec URL stays the same.
// ─────────────────────────────────────────────────

const SHEET_ID = '1fndqHWR16sAJFj7S4HZDQ9tw-_QObzvglzFORPfuomM';

const HEADERS = [
  'Timestamp',
  'Order #',
  'Customer Name',
  'Email',
  'Phone',
  'Email Opt-In (CASL)',
  'VIN',
  'Vehicle',
  'Year',
  'Make',
  'Model',
  'Trim',
  'Search Method',
  'Items Ordered',
  'Add-ons',
  'Subtotal',
  'Add-on Total',
  'Tax',
  'Order Total',
  'Installation Service',
  'Appointment Date',
  'Appointment Time',
  'Payment Method',
  'Payment Status',
];

// Columns for the Service Bookings tab (must match the dispatch script).
const SERVICE_HEADERS = ['Date', 'Time', 'Customer', 'Phone', 'Vehicle', 'Service', 'Notes'];

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    const ss = SpreadsheetApp.openById(SHEET_ID);

    // ── Service-only bookings (from the website "Book a Service" form) ──
    // Routed here by type:'service'. Writes to the Service Bookings tab so
    // it shows up on the dispatch board. Never touches the Orders tab.
    if (data.type === 'service') {
      // Owner booking from pctires.ca/book for a website order: MOVE that order's
      // own Appointment Date/Time on the Orders tab instead of adding a second job.
      // If the order isn't on the Orders tab, fall through to Service Bookings.
      if (data.orderNumber && data.replaceOrderAppt) {
        var moved = updateOrderAppointment(ss, data);
        if (moved) {
          try { buildDispatch(ss); } catch (e) {}
          return ContentService
            .createTextOutput(JSON.stringify({ status: 'ok', type: 'order', rows: moved }))
            .setMimeType(ContentService.MimeType.JSON);
        }
      }
      let svcSheet = ss.getSheetByName('Service Bookings');
      if (!svcSheet) {
        svcSheet = ss.insertSheet('Service Bookings');
        svcSheet.appendRow(SERVICE_HEADERS);
        svcSheet.getRange(1, 1, 1, SERVICE_HEADERS.length)
          .setFontWeight('bold').setBackground('#1a1a1a').setFontColor('#f5c518');
        svcSheet.setFrozenRows(1);
      }
      svcSheet.appendRow([
        data.preferredDate  || '',
        data.preferredTime  || '',
        data.customerName   || '',
        data.customerPhone  || '',
        data.vehicle        || '',
        (data.service || '') + (data.quantity ? '  ×' + data.quantity : ''),
        data.notes          || '',
      ]);
      // Rebuild the dispatch board so this booking appears at the top immediately.
      // Wrapped so a board error can never break the booking write.
      try { buildDispatch(ss); } catch (e) {}
      return ContentService
        .createTextOutput(JSON.stringify({ status: 'ok', type: 'service' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // ── Orders sheet ──────────────────────────────
    let ordersSheet = ss.getSheetByName('Orders');
    if (!ordersSheet) {
      ordersSheet = ss.insertSheet('Orders');
      ordersSheet.appendRow(HEADERS);
      ordersSheet.getRange(1, 1, 1, HEADERS.length)
        .setFontWeight('bold')
        .setBackground('#1a1a1a')
        .setFontColor('#f5c518');
      ordersSheet.setFrozenRows(1);
    }

    // Self-healing migration: make sure the payment columns exist on an
    // Orders tab that predates them, so old sheets get the new columns too.
    var hdr = ordersSheet.getRange(1, 1, 1, ordersSheet.getLastColumn()).getValues()[0].map(String);
    ['Payment Method', 'Payment Status'].forEach(function (h) {
      if (hdr.indexOf(h) === -1) {
        ordersSheet.getRange(1, hdr.length + 1).setValue(h)
          .setFontWeight('bold').setBackground('#1a1a1a').setFontColor('#f5c518');
        hdr.push(h);
      }
    });

    ordersSheet.appendRow([
      data.timestamp        || new Date().toISOString(),
      data.orderNumber      || '',
      data.customerName     || '',
      data.customerEmail    || '',
      data.customerPhone    || '',
      data.caslOptIn        || 'No',
      data.vin              || '',
      data.vehicle          || '',
      data.vehicleYear      || '',
      data.vehicleMake      || '',
      data.vehicleModel     || '',
      data.vehicleTrim      || '',
      data.searchMethod     || '',
      data.items            || '',
      data.addons           || '',
      data.subtotal         || '',
      data.addonTotal       || '',
      data.tax              || '',
      data.total            || '',
      data.installationService || '',
      data.appointmentDate  || '',
      data.appointmentTime  || '',
      data.paymentMethod    || 'Card',
      data.paymentStatus    || '',
    ]);

    // ── Email list sheet (CASL opt-ins only) ──────
    if (data.caslOptIn === 'Yes' && data.customerEmail) {
      let emailSheet = ss.getSheetByName('Email List');
      if (!emailSheet) {
        emailSheet = ss.insertSheet('Email List');
        emailSheet.appendRow(['Date Added', 'Name', 'Email', 'Phone', 'Vehicle', 'VIN', 'Source']);
        emailSheet.getRange(1, 1, 1, 7)
          .setFontWeight('bold')
          .setBackground('#1a1a1a')
          .setFontColor('#f5c518');
        emailSheet.setFrozenRows(1);
      }
      // Only add if email not already in list
      const existing = emailSheet.getDataRange().getValues().flat();
      if (!existing.includes(data.customerEmail)) {
        emailSheet.appendRow([
          new Date().toLocaleDateString('en-CA'),
          data.customerName    || '',
          data.customerEmail   || '',
          data.customerPhone   || '',
          data.vehicle         || '',
          data.vin             || '',
          'pctires.ca checkout',
        ]);
      }
    }

    // Rebuild the dispatch board so a booked install shows on the board immediately.
    try { buildDispatch(ss); } catch (e) {}

    return ContentService
      .createTextOutput(JSON.stringify({ status: 'ok' }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch(err) {
    return ContentService
      .createTextOutput(JSON.stringify({ status: 'error', message: err.message }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// Sets Appointment Date/Time on every Orders row for data.orderNumber.
// Returns how many rows changed (0 = order not found).
function updateOrderAppointment(ss, data) {
  var sh = ss.getSheetByName('Orders');
  if (!sh || sh.getLastRow() < 2) return 0;
  var vals = sh.getDataRange().getValues();
  var hdr = vals[0].map(function (x) { return String(x).trim(); });
  var cOrd = hdr.indexOf('Order #'), cDate = hdr.indexOf('Appointment Date'),
      cTime = hdr.indexOf('Appointment Time'), cSvc = hdr.indexOf('Installation Service');
  if (cOrd < 0 || cDate < 0 || cTime < 0) return 0;
  var want = String(data.orderNumber).trim().toUpperCase(), n = 0;
  for (var r = 1; r < vals.length; r++) {
    if (String(vals[r][cOrd]).trim().toUpperCase() !== want) continue;
    sh.getRange(r + 1, cDate + 1).setValue(data.preferredDate || '');
    sh.getRange(r + 1, cTime + 1).setValue(data.preferredTime || '');
    if (cSvc > -1 && !String(vals[r][cSvc]).trim() && data.service) sh.getRange(r + 1, cSvc + 1).setValue(data.service);
    n++;
  }
  return n;
}

// Test function — run manually to verify sheet access
function testWrite() {
  doPost({ postData: { contents: JSON.stringify({
    timestamp: new Date().toISOString(),
    orderNumber: 'PCT-TEST01',
    customerName: 'Caleb Postma',
    customerEmail: 'calebpostma@gmail.com',
    customerPhone: '519-380-5104',
    caslOptIn: 'Yes',
    vin: '2GCUKREC4P1234567',
    vehicle: '2023 Chevrolet Silverado 1500 LT Trail Boss',
    vehicleYear: '2023',
    vehicleMake: 'Chevrolet',
    vehicleModel: 'Silverado 1500',
    vehicleTrim: 'LT Trail Boss',
    searchMethod: 'vin',
    items: '4× Pirelli Scorpion XTM AT (275/65R18)',
    addons: 'Wiper Blade Replacement, Torque Re-check',
    subtotal: '345.08',
    addonTotal: '29.99',
    tax: '48.71',
    total: '523.78',
    installationService: '4-Tire Mount & Balance',
    appointmentDate: 'March 15, 2026',
    appointmentTime: '10:00 AM',
  })}});
}

// Test function — service booking path
function testServiceWrite() {
  doPost({ postData: { contents: JSON.stringify({
    type: 'service',
    service: 'Seasonal Swap',
    customerName: 'Test Customer',
    customerPhone: '519-000-0000',
    customerEmail: 'test@example.com',
    vehicle: '2021 Ford F-150',
    notes: 'Tires stored on site',
    preferredDate: 'July 25, 2026',
    preferredTime: '10:00 AM',
  })}});
}
