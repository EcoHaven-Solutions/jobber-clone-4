let customers = [];
let jobs = [];
let quotes = [];
let invoices = [];
let editingCustomerId = null;
let mapboxAccessToken = ''; // loaded from settings once loadSettings() runs
let editingJobId = null;
let editingQuoteId = null;
let currentQuoteNumber = null;
let editingInvoiceId = null;
let currentInvoiceNumber = null;
let lineItemCounter = 0;

const STATUS_LABELS = {
  scheduled: 'Scheduled',
  in_progress: 'In progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

const QUOTE_STATUS_LABELS = {
  draft: 'Draft',
  sent: 'Sent',
  approved: 'Approved',
  declined: 'Declined',
};

const INVOICE_STATUS_LABELS = {
  unpaid: 'Unpaid',
  paid: 'Paid',
};

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ===================== View switching =====================

const navItems = document.querySelectorAll('.nav-item[data-view]');
const views = document.querySelectorAll('.view');

navItems.forEach((btn) => {
  btn.addEventListener('click', () => {
    navItems.forEach((b) => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    const target = btn.dataset.view;
    views.forEach((v) => {
      v.hidden = v.id !== `view-${target}`;
    });
    if ((target === 'schedule' || target === 'today') && window.initRouteMap) window.initRouteMap(); // MERGE-SCHEDULE-PATCH
    if (target === 'reports' && reportYearSelect.value) loadReportForYear(reportYearSelect.value);
    if (target === 'reminders') loadOutbox(); // OUTBOX-MOVE
  });
});

// ===================== Customers =====================

const rowsEl = document.getElementById('customer-rows');
const emptyEl = document.getElementById('empty-state');
const countEl = document.getElementById('customer-count');
const searchEl = document.getElementById('search-input');

const overlay = document.getElementById('overlay');
const drawer = document.getElementById('drawer');
const form = document.getElementById('customer-form');
const drawerTitle = document.getElementById('drawer-title');
const drawerIdTag = document.getElementById('drawer-id-tag');
const deleteBtn = document.getElementById('btn-delete-customer');

async function loadCustomers() {
  customers = await window.api.customers.list();
  renderCustomers();
  populateJobCustomerSelect();
  populateQuoteCustomerSelect();
  populateInvoiceCustomerSelect();
  loadReferralReport().catch(() => {});
}

function renderCustomers() {
  const query = searchEl.value.trim().toLowerCase();
  const filtered = query
    ? customers.filter((c) =>
        [c.name, c.phone, c.email].some((f) => (f || '').toLowerCase().includes(query))
      )
    : customers;

  countEl.textContent = `${customers.length} on file`;
  rowsEl.innerHTML = '';

  if (filtered.length === 0) {
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;

  for (const c of filtered) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td onclick="event.stopPropagation()"><input type="checkbox" class="customer-select-checkbox" value="${c.id}" style="width:auto;" ${selectedCustomerIds.has(c.id) ? 'checked' : ''} /></td>
      <td class="cell-id">C-${String(c.id).padStart(4, '0')}</td>
      <td class="cell-name">${escapeHtml(c.name)}</td>
      <td>${escapeHtml(c.phone || '—')}</td>
      <td>${escapeHtml(c.email || '—')}</td>
      <td>${escapeHtml(c.city || '—')}</td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', () => openCustomerDrawer(c));
    tr.querySelector('.customer-select-checkbox').addEventListener('change', (e) => {
      if (e.target.checked) selectedCustomerIds.add(c.id);
      else selectedCustomerIds.delete(c.id);
      updateDeleteSelectedButton('customer', selectedCustomerIds);
    });
    rowsEl.appendChild(tr);
  }
}

const selectedCustomerIds = new Set();

document.getElementById('customer-select-all').addEventListener('change', (e) => {
  document.querySelectorAll('.customer-select-checkbox').forEach((cb) => {
    cb.checked = e.target.checked;
    const id = Number(cb.value);
    if (e.target.checked) selectedCustomerIds.add(id);
    else selectedCustomerIds.delete(id);
  });
  updateDeleteSelectedButton('customer', selectedCustomerIds);
});

document.getElementById('btn-delete-selected-customers').addEventListener('click', async () => {
  const count = selectedCustomerIds.size;
  const confirmed = confirm(
    `Delete ${count} customer(s)? This also permanently deletes all of their jobs, estimates, and invoices. This can't be undone.`
  );
  if (!confirmed) return;

  const btn = document.getElementById('btn-delete-selected-customers');
  btn.disabled = true;
  btn.textContent = 'Deleting…';

  for (const id of selectedCustomerIds) {
    await window.api.customers.delete(id);
  }
  selectedCustomerIds.clear();
  btn.disabled = false;

  await loadCustomers();
  await loadJobs();
});

function openCustomerDrawer(customer = null) {
  editingCustomerId = customer ? customer.id : null;
  form.reset();

  if (customer) {
    drawerTitle.textContent = 'Edit customer';
    drawerIdTag.textContent = `C-${String(customer.id).padStart(4, '0')}`;
    deleteBtn.hidden = false;
    for (const key of ['name', 'phone', 'email', 'address', 'city', 'state', 'zip', 'notes', 'zone_count', 'controller_brand', 'backflow_due_date', 'system_notes']) {
      if (form.elements[key]) form.elements[key].value = customer[key] || '';
    }
    form.elements.exclude_from_mass_comms.checked = !!customer.exclude_from_mass_comms;
    document.getElementById('customer-referral-code-wrap').hidden = !customer.referral_code;
    document.getElementById('customer-referral-code').value = customer.referral_code || '';
  } else {
    drawerTitle.textContent = 'New customer';
    drawerIdTag.textContent = 'NEW';
    deleteBtn.hidden = true;
    document.getElementById('customer-referral-code-wrap').hidden = true;
    document.getElementById('customer-referral-code').value = '';
  }

  renderCustomerCardStatus(customer); // AUTOPAY-PATCH
  renderCommsHistory(customer ? { customerId: customer.id } : null); // TWO-LINES-SYNC
  overlay.hidden = false;
  drawer.hidden = false;
}

function closeCustomerDrawer() {
  overlay.hidden = true;
  drawer.hidden = true;
  editingCustomerId = null;
}

document.getElementById('btn-copy-referral-code')?.addEventListener('click', async () => {
  const code = document.getElementById('customer-referral-code').value;
  if (!code) return;
  await navigator.clipboard.writeText(code);
  document.getElementById('customer-referral-copy-status').textContent = 'Copied';
});

// ---- Address autocomplete (free, via OpenStreetMap's Nominatim) ----

const addressInput = document.getElementById('customer-address-input');
const addressSuggestionsEl = document.getElementById('address-suggestions');
let addressSearchTimer = null;
let addressSearchToken = 0;

function hideAddressSuggestions() {
  addressSuggestionsEl.hidden = true;
  addressSuggestionsEl.innerHTML = '';
}

addressInput.addEventListener('input', () => {
  const query = addressInput.value.trim();
  clearTimeout(addressSearchTimer);

  if (query.length < 5) {
    hideAddressSuggestions();
    return;
  }

  const thisToken = ++addressSearchToken;
  addressSearchTimer = setTimeout(async () => {
    try {
      const suggestions = mapboxAccessToken
        ? await fetchMapboxSuggestions(query)
        : await fetchNominatimSuggestions(query);

      if (thisToken !== addressSearchToken) return; // a newer keystroke superseded this search

      if (!suggestions || suggestions.length === 0) {
        hideAddressSuggestions();
        return;
      }

      addressSuggestionsEl.innerHTML = suggestions
        .map((s, i) => `<div class="address-suggestion-item" data-index="${i}">${escapeHtml(s.label)}</div>`)
        .join('');
      addressSuggestionsEl.hidden = false;

      addressSuggestionsEl.querySelectorAll('.address-suggestion-item').forEach((el) => {
        el.addEventListener('click', () => {
          const s = suggestions[Number(el.dataset.index)];
          form.elements.address.value = s.address || '';
          form.elements.city.value = s.city || '';
          form.elements.state.value = s.state || '';
          form.elements.zip.value = s.zip || '';
          hideAddressSuggestions();
        });
      });
    } catch (err) {
      hideAddressSuggestions();
    }
  }, 350); // debounce so we're not hammering the geocoding service on every keystroke
});

// Mapbox Geocoding v6 -- much better accuracy than the free fallback,
// especially for rural addresses. Requires a free Mapbox token (Settings).
async function fetchMapboxSuggestions(query) {
  const url = `https://api.mapbox.com/search/geocode/v6/forward?q=${encodeURIComponent(query)}&access_token=${mapboxAccessToken}&country=us&types=address&autocomplete=true&limit=5`;
  const res = await fetch(url);
  const data = await res.json();
  if (!data.features) return [];

  return data.features.map((f) => {
    const ctx = f.properties.context || {};
    return {
      label: f.properties.full_address || f.properties.name,
      address: [ctx.address?.address_number, ctx.street?.name || ctx.address?.street_name].filter(Boolean).join(' ') || f.properties.name,
      city: ctx.place?.name || ctx.locality?.name || '',
      state: ctx.region?.region_code || ctx.region?.name || '',
      zip: ctx.postcode?.name || '',
    };
  });
}

// Free fallback (OpenStreetMap/Nominatim) used only if no Mapbox token has
// been set up yet in Settings -- lower accuracy but keeps things working.
async function fetchNominatimSuggestions(query) {
  const res = await fetch(
    `https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=5&countrycodes=us&q=${encodeURIComponent(query)}`
  );
  const results = await res.json();
  return (results || []).map((r) => {
    const addr = r.address || {};
    return {
      label: r.display_name,
      address: [addr.house_number, addr.road].filter(Boolean).join(' '),
      city: addr.city || addr.town || addr.village || addr.hamlet || '',
      state: addr.state ? stateAbbreviation(addr.state) : '',
      zip: addr.postcode || '',
    };
  });
}

document.addEventListener('click', (e) => {
  if (!addressSuggestionsEl.contains(e.target) && e.target !== addressInput) {
    hideAddressSuggestions();
  }
});

const US_STATE_ABBREVIATIONS = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA',
  colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA',
  kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD',
  massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO',
  montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
  'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH',
  oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT',
  virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};

function stateAbbreviation(name) {
  return US_STATE_ABBREVIATIONS[name.toLowerCase()] || name;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form).entries());
  if (!data.name.trim()) return;

  try {
    if (editingCustomerId) {
      await window.api.customers.update(editingCustomerId, data);
    } else {
      await window.api.customers.create(data);
    }
  } catch (err) {
    alert(`Couldn't save customer: ${err.message}`);
    return;
  }

  closeCustomerDrawer();
  await loadCustomers();
  await loadJobs();
});

deleteBtn.addEventListener('click', async () => {
  if (!editingCustomerId) return;
  const confirmed = confirm('Delete this customer? This also removes their job history and cannot be undone.');
  if (!confirmed) return;

  await window.api.customers.delete(editingCustomerId);
  closeCustomerDrawer();
  await loadCustomers();
  await loadJobs();
});

document.getElementById('btn-new-customer').addEventListener('click', () => openCustomerDrawer());

// ---- CSV customer import ----

const CUSTOMER_CSV_FIELDS = [
  'name', 'email', 'phone', 'address', 'city', 'state', 'zip', 'notes',
  'zone_count', 'controller_brand', 'backflow_due_date', 'system_notes',
];

function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

function csvRowsToCustomers(rows) {
  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  return rows.slice(1).map((row) => {
    const obj = {};
    headers.forEach((header, i) => {
      if (CUSTOMER_CSV_FIELDS.includes(header)) {
        obj[header] = (row[i] || '').trim();
      }
    });
    return obj;
  });
}

let parsedImportRows = [];

document.getElementById('btn-import-csv').addEventListener('click', () => {
  document.getElementById('customer-csv-input').click();
});

document.getElementById('customer-csv-input').addEventListener('change', () => {
  const file = document.getElementById('customer-csv-input').files[0];
  if (!file) return;
  const isExcel = /\.xlsx?$/i.test(file.name);
  const reader = new FileReader();

  reader.onload = () => {
    let rows;
    if (isExcel) {
      const workbook = XLSX.read(reader.result, { type: 'array' });
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1, raw: false, defval: '' });
    } else {
      rows = parseCSV(reader.result);
    }

    parsedImportRows = csvRowsToCustomers(rows).filter((c) => c.name);

    const summaryEl = document.getElementById('import-summary');
    const previewRowsEl = document.getElementById('import-preview-rows');
    const skippedCount = rows.length - 1 - parsedImportRows.length;

    summaryEl.textContent = `${parsedImportRows.length} customer(s) ready to import${skippedCount > 0 ? ` (${skippedCount} row(s) skipped — no name)` : ''}.`;
    previewRowsEl.innerHTML = parsedImportRows
      .slice(0, 50)
      .map(
        (c) => `<tr><td>${escapeHtml(c.name || '')}</td><td>${escapeHtml(c.phone || '')}</td><td>${escapeHtml(c.email || '')}</td><td>${escapeHtml(c.city || '')}</td></tr>`
      )
      .join('');

    document.getElementById('import-overlay').hidden = false;
    document.getElementById('import-drawer').hidden = false;
    document.getElementById('customer-csv-input').value = '';
  };

  if (isExcel) reader.readAsArrayBuffer(file);
  else reader.readAsText(file);
});

function closeImportDrawer() {
  document.getElementById('import-overlay').hidden = true;
  document.getElementById('import-drawer').hidden = true;
  parsedImportRows = [];
}

document.getElementById('btn-close-import-drawer').addEventListener('click', closeImportDrawer);
document.getElementById('btn-cancel-import').addEventListener('click', closeImportDrawer);
document.getElementById('import-overlay').addEventListener('click', closeImportDrawer);

document.getElementById('btn-confirm-import').addEventListener('click', async () => {
  if (parsedImportRows.length === 0) {
    alert('No valid rows to import.');
    return;
  }
  const confirmBtn = document.getElementById('btn-confirm-import');
  confirmBtn.disabled = true;
  confirmBtn.textContent = 'Importing…';

  const result = await window.api.customers.bulkImport(parsedImportRows);

  confirmBtn.disabled = false;
  confirmBtn.textContent = 'Import customers';
  closeImportDrawer();
  await loadCustomers();
  alert(`Imported: ${result.created.length} new, ${result.updatedCount || 0} updated (matched existing).${result.skippedCount ? ` Skipped ${result.skippedCount} row(s) with no name.` : ''}`);
});

document.getElementById('btn-download-template').addEventListener('click', (e) => {
  e.preventDefault();
  const csv = CUSTOMER_CSV_FIELDS.join(',') + '\n' + 'Jane Smith,jane@example.com,555-123-4567,123 Main St,Kennewick,WA,99336,Gate code 1234,6,Rain Bird,2026-04-01,Backflow near garage';
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'customer-import-template.csv';
  a.click();
  URL.revokeObjectURL(url);
});
document.getElementById('btn-close-drawer').addEventListener('click', closeCustomerDrawer);
document.getElementById('btn-cancel-drawer').addEventListener('click', closeCustomerDrawer);
overlay.addEventListener('click', closeCustomerDrawer);
searchEl.addEventListener('input', renderCustomers);

// ===================== Jobs =====================

const jobRowsEl = document.getElementById('job-rows');
const jobEmptyEl = document.getElementById('job-empty-state');
const jobCountEl = document.getElementById('job-count');
const jobStatusFilter = document.getElementById('job-status-filter');

const jobOverlay = document.getElementById('job-overlay');
const jobDrawer = document.getElementById('job-drawer');
const jobForm = document.getElementById('job-form');
const jobDrawerTitle = document.getElementById('job-drawer-title');
const jobDrawerIdTag = document.getElementById('job-drawer-id-tag');
const jobDeleteBtn = document.getElementById('btn-delete-job');
const jobCreateInvoiceBtn = document.getElementById('btn-create-invoice-from-job');
const jobNextOccurrenceBtn = document.getElementById('btn-next-occurrence');
const jobSendReminderBtn = document.getElementById('btn-send-reminder');
const jobRequestReviewBtn = document.getElementById('btn-request-review');
const jobPhotoInput = document.getElementById('job-photo-input');
const jobPhotoTypeSelect = document.getElementById('job-photo-type');
const jobPhotoGallery = document.getElementById('job-photo-gallery');
const jobCustomerSelect = document.getElementById('job-customer-select');

function populateJobCustomerSelect() {
  const current = jobCustomerSelect.value;
  jobCustomerSelect.innerHTML = customers
    .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join('');
  if (current) jobCustomerSelect.value = current;
}

async function loadJobs() {
  jobs = await window.api.jobs.list();
  renderJobs();
  renderWeekView();
  renderUnscheduledJobs();
  populateInvoiceJobSelect();
}

function renderUnscheduledJobs() {
  const wrap = document.getElementById('unscheduled-jobs-wrap');
  const listEl = document.getElementById('unscheduled-jobs-list');
  const needsDate = jobs.filter((j) => !j.scheduled_date && j.status !== 'cancelled' && j.status !== 'completed');

  if (needsDate.length === 0) {
    wrap.hidden = true;
    return;
  }

  wrap.hidden = false;
  listEl.innerHTML = needsDate
    .map(
      (j) => `
      <div class="unscheduled-job-row" data-job-id="${j.id}">
        <div>
          <div class="ujr-title">${escapeHtml(j.title)}</div>
          <div class="ujr-customer">${escapeHtml(j.customer_name)}</div>
        </div>
        <span>›</span>
      </div>`
    )
    .join('');

  listEl.querySelectorAll('.unscheduled-job-row').forEach((row) => {
    row.addEventListener('click', () => {
      const job = jobs.find((j) => j.id === Number(row.dataset.jobId));
      if (job) openJobDrawer(job);
    });
  });
}

function formatTimeOnly(timeStr) {
  if (!timeStr) return null;
  const [h, m] = timeStr.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function formatTimeRange(startTime, endTime) {
  const start = formatTimeOnly(startTime);
  if (!start) return null;
  const end = formatTimeOnly(endTime);
  return end ? `${start}–${end}` : start;
}

function formatDate(dateStr, timeStr, timeEndStr) {
  if (!dateStr) return '<span class="badge badge-needs-schedule">Needs scheduling</span>';
  const d = new Date(`${dateStr}T${timeStr || '00:00'}`);
  const dateLabel = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const timeRange = formatTimeRange(timeStr, timeEndStr);
  if (!timeRange) return `${dateLabel} · <span class="text-muted">no time set</span>`;
  return `${dateLabel} · ${timeRange}`;
}

function renderJobs() {
  const statusQuery = jobStatusFilter.value;
  const filtered = statusQuery ? jobs.filter((j) => j.status === statusQuery) : jobs;

  jobCountEl.textContent = `${jobs.length} total`;
  jobRowsEl.innerHTML = '';

  if (filtered.length === 0) {
    jobEmptyEl.hidden = false;
    return;
  }
  jobEmptyEl.hidden = true;

  for (const j of filtered) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td onclick="event.stopPropagation()"><input type="checkbox" class="job-select-checkbox" value="${j.id}" style="width:auto;" ${selectedJobIds.has(j.id) ? 'checked' : ''} /></td>
      <td class="cell-id">J-${String(j.id).padStart(4, '0')}</td>
      <td>${formatDate(j.scheduled_date, j.scheduled_time, j.scheduled_time_end)}</td>
      <td class="cell-name">${escapeHtml(j.title)}</td>
      <td>${escapeHtml(j.customer_name)}</td>
      <td><span class="badge badge-${j.status}">${STATUS_LABELS[j.status] || j.status}</span></td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', () => openJobDrawer(j));
    tr.querySelector('.job-select-checkbox').addEventListener('change', (e) => {
      if (e.target.checked) selectedJobIds.add(j.id);
      else selectedJobIds.delete(j.id);
      updateDeleteSelectedButton('job', selectedJobIds);
    });
    jobRowsEl.appendChild(tr);
  }
}

const selectedJobIds = new Set();

// Shared by Jobs/Estimates/Invoices "Delete selected" buttons.
function updateDeleteSelectedButton(kind, selectedSet) {
  const btn = document.getElementById(`btn-delete-selected-${kind}s`);
  if (selectedSet.size > 0) {
    btn.hidden = false;
    btn.textContent = `Delete selected (${selectedSet.size})`;
  } else {
    btn.hidden = true;
  }
  const selectAll = document.getElementById(`${kind}-select-all`);
  const total = document.querySelectorAll(`.${kind}-select-checkbox`).length;
  selectAll.checked = selectedSet.size > 0 && selectedSet.size === total;
}

document.getElementById('job-select-all').addEventListener('change', (e) => {
  document.querySelectorAll('.job-select-checkbox').forEach((cb) => {
    cb.checked = e.target.checked;
    const id = Number(cb.value);
    if (e.target.checked) selectedJobIds.add(id);
    else selectedJobIds.delete(id);
  });
  updateDeleteSelectedButton('job', selectedJobIds);
});

document.getElementById('btn-delete-selected-jobs').addEventListener('click', async () => {
  const count = selectedJobIds.size;
  if (!confirm(`Delete ${count} job(s)? This can't be undone.`)) return;

  const btn = document.getElementById('btn-delete-selected-jobs');
  btn.disabled = true;
  btn.textContent = 'Deleting…';

  for (const id of selectedJobIds) {
    await window.api.jobs.delete(id);
  }
  selectedJobIds.clear();
  btn.disabled = false;

  await loadJobs();
});

async function renderJobPhotoGallery(jobId) {
  jobPhotoGallery.innerHTML = '';
  if (!jobId) return;
  const photos = await window.api.jobPhotos.list(jobId);
  for (const photo of photos) {
    const item = document.createElement('div');
    item.className = 'photo-gallery-item';
    item.innerHTML = `
      <img src="${receiptUrl(photo.filename)}" />
      <span class="photo-tag">${photo.type}</span>
      <button type="button" class="photo-remove" aria-label="Remove photo">&times;</button>
    `;
    item.querySelector('.photo-remove').addEventListener('click', async () => {
      await window.api.jobPhotos.delete(photo.id, jobId);
      renderJobPhotoGallery(jobId);
    });
    jobPhotoGallery.appendChild(item);
  }
}

const jobLineItemRowsEl = document.getElementById('job-line-item-rows');

function addJobLineItemRow(item = {}) {
  jobLineItemRowsEl.appendChild(createLineItemRow(item, updateJobTotal));
}

function updateJobTotal() {
  const subtotal = sumLineItemsFrom(jobLineItemRowsEl);
  document.getElementById('job-subtotal-display').textContent = formatCurrency(subtotal);
}

async function openJobDrawer(job = null) {
  editingJobId = job ? job.id : null;
  jobForm.reset();
  populateJobCustomerSelect();
  jobPhotoGallery.innerHTML = '';
  jobLineItemRowsEl.innerHTML = '';

  if (job) {
    const fullJob = await window.api.jobs.get(job.id);
    jobDrawerTitle.textContent = 'Edit job';
    jobDrawerIdTag.textContent = `J-${String(job.id).padStart(4, '0')}`;
    jobDeleteBtn.hidden = false;
    jobCreateInvoiceBtn.hidden = false;
    jobNextOccurrenceBtn.hidden = !job.scheduled_date || job.repeat_interval === 'none';
    jobSendReminderBtn.hidden = false;
    jobRequestReviewBtn.hidden = job.status !== 'completed';
    document.getElementById('btn-text-review').hidden = job.status !== 'completed';
    jobForm.elements.customer_id.value = job.customer_id;
    jobForm.elements.title.value = job.title || '';
    jobForm.elements.scheduled_date.value = job.scheduled_date || '';
    jobForm.elements.scheduled_time.value = job.scheduled_time || '';
    jobForm.elements.scheduled_time_end.value = job.scheduled_time_end || '';
    jobForm.elements.status.value = job.status || 'scheduled';
    jobForm.elements.repeat_interval.value = job.repeat_interval || 'none';
    jobForm.elements.description.value = job.description || '';
    (fullJob.items && fullJob.items.length ? fullJob.items : [{}]).forEach(addJobLineItemRow);
    updateJobTotal();
    renderJobPhotoGallery(job.id);
    const assignedIds = await window.api.jobEmployees.listForJob(job.id);
    renderJobEmployeeCheckboxes(assignedIds);
    renderJobProfitability(job.id);
    renderJobSignaturePreview(job);
  } else {
    jobDrawerTitle.textContent = 'New job';
    jobDrawerIdTag.textContent = 'NEW';
    jobDeleteBtn.hidden = true;
    jobCreateInvoiceBtn.hidden = true;
    jobNextOccurrenceBtn.hidden = true;
    jobSendReminderBtn.hidden = true;
    jobRequestReviewBtn.hidden = true;
    document.getElementById('btn-text-review').hidden = true;
    addJobLineItemRow();
    updateJobTotal();
    renderJobEmployeeCheckboxes([]);
    document.getElementById('job-profitability-wrap').hidden = true;
    document.getElementById('job-signature-preview-wrap').hidden = true;
  }

  jobOverlay.hidden = false;
  jobDrawer.hidden = false;
}

function renderJobProfitability(jobId) {
  const wrap = document.getElementById('job-profitability-wrap');
  const invoice = invoices.find((i) => i.job_id === jobId);

  if (!invoice) {
    wrap.hidden = true;
    return;
  }

  const jobExpenses = expenses.filter((e) => e.job_id === jobId).reduce((s, e) => s + e.amount, 0);
  const jobMileage = mileageTrips.filter((t) => t.job_id === jobId).reduce((s, t) => s + t.miles * mileageRate, 0);
  const costs = jobExpenses + jobMileage;
  const margin = invoice.total - costs;

  document.getElementById('job-profit-invoiced').textContent = formatCurrency(invoice.total);
  document.getElementById('job-profit-costs').textContent = formatCurrency(costs);
  document.getElementById('job-profit-margin').textContent = formatCurrency(margin);
  wrap.hidden = false;
}

function renderJobEmployeeCheckboxes(selectedIds) {
  const wrap = document.getElementById('job-employee-list');
  const activeEmployees = employees.filter((e) => e.active);
  if (activeEmployees.length === 0) {
    wrap.innerHTML = '<p class="empty-sub" style="margin:0;">No employees added yet.</p>';
    return;
  }
  wrap.innerHTML = activeEmployees
    .map(
      (e) => `
      <label style="display:flex; flex-direction:row; align-items:center; gap:8px; font-size:14px; padding:8px 10px; margin:0; white-space:nowrap;">
        <input type="checkbox" class="job-employee-checkbox" value="${e.id}" ${selectedIds.includes(e.id) ? 'checked' : ''} style="width:18px; height:18px; min-width:18px; flex:none; margin:0;" />
        <span>${escapeHtml(e.name)}</span>
      </label>`
    )
    .join('');
}

function closeJobDrawer() {
  jobOverlay.hidden = true;
  jobDrawer.hidden = true;
  editingJobId = null;
}

jobForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(jobForm).entries());
  if (!data.title.trim() || !data.customer_id) return;

  data.items = collectLineItemsFrom(jobLineItemRowsEl);

  let jobId = editingJobId;
  if (editingJobId) {
    await window.api.jobs.update(editingJobId, data);
  } else {
    const created = await window.api.jobs.create(data);
    jobId = created.id;
  }

  const assignedEmployeeIds = Array.from(document.querySelectorAll('.job-employee-checkbox:checked')).map((cb) => Number(cb.value));
  await window.api.jobEmployees.setForJob(jobId, assignedEmployeeIds);

  closeJobDrawer();
  await loadJobs();
});

jobDeleteBtn.addEventListener('click', async () => {
  if (!editingJobId) return;
  const confirmed = confirm('Delete this job? This cannot be undone.');
  if (!confirmed) return;

  await window.api.jobs.delete(editingJobId);
  closeJobDrawer();
  await loadJobs();
});

document.getElementById('btn-new-job').addEventListener('click', () => {
  if (customers.length === 0) {
    alert('Add a customer first, then you can schedule a job for them.');
    return;
  }
  openJobDrawer();
});
document.getElementById('btn-close-job-drawer').addEventListener('click', closeJobDrawer);
document.getElementById('btn-cancel-job-drawer').addEventListener('click', closeJobDrawer);
jobCreateInvoiceBtn.addEventListener('click', async () => {
  const job = jobs.find((j) => j.id === editingJobId);
  if (!job) return;
  const fullJob = await window.api.jobs.get(job.id);
  closeJobDrawer();
  openInvoiceDrawer(null, fullJob);
});

// Opens the phone's default texting app (Messages, or Google Voice if set
// as default) with the number and message pre-filled, ready to send.
// On desktop, sms: links don't reliably do anything (Safari has no way to
// hand them off), so we open Google Voice directly instead -- if it's
// pinned to the Dock/installed as an app, macOS should route it there.
function openTextCompose(phone, text) {
  const digits = (phone || '').replace(/[^\d+]/g, '');
  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 0 && Math.min(screen.width, screen.height) <= 700); // MOBILE-TEXT-PATCH: Chrome 'Desktop site' mode hides the phone's user-agent

  // TWO-LINES-SYNC: hand the text to Two Lines, which sends it from the work
  // SIM. Works from the computer too, so it's checked before the phone-only modes.
  let tlMode = 'sms';
  try { tlMode = localStorage.getItem('eh_text_mode') || 'sms'; } catch (e) { /* optional */ }
  if (tlMode === 'twolines' && digits) {
    queueTwoLinesText(phone, text);
    return;
  }

  // TEXT-MODE-PATCH: choose what "Copy for text" does on a phone (Settings -> Texting)
  if (isMobile) {
    let mode = 'sms';
    try { mode = localStorage.getItem('eh_text_mode') || 'sms'; } catch (e) { /* optional */ }
    if (mode === 'copy' || mode === 'share') {
      try { navigator.clipboard.writeText(text); } catch (e) { /* optional */ }
      if (mode === 'share' && navigator.share && text) {
        navigator.share({ text }).catch(() => {});
        return;
      }
      alert('The message is copied.' + (phone ? '\n\nOpen Two Lines, start a text to ' + phone + ', and paste it.' : '\n\nOpen your texting app and paste it.'));
      return;
    }
  }
  if (isMobile && digits) {
    window.open(`sms:${digits}?&body=${encodeURIComponent(text)}`, '_blank');
  } else {
    // MESSAGES-WEB-PATCH: send from the computer through Google Messages for web
    // (paired with your Pixel, so it goes out from your Pixel's number).
    window.open('https://messages.google.com/web/', '_blank');
    alert(
      'Opened Google Messages for web.\n\n' +
      '1. Click "Start chat"' + (digits ? ' and type ' + phone : '') + '.\n' +
      '2. Paste the message (Cmd+V on a Mac, Ctrl+V on Windows) -- it is already copied.\n' +
      '3. Press Send.'
    );
  }
}

function buildJobCopyText() {
  const customerId = jobForm.elements.customer_id.value;
  const customer = customers.find((c) => c.id === Number(customerId));
  const title = jobForm.elements.title.value || 'Job';
  const scheduledDate = jobForm.elements.scheduled_date.value;
  const timeRange = formatTimeRange(jobForm.elements.scheduled_time.value, jobForm.elements.scheduled_time_end.value);
  const notes = jobForm.elements.description.value;

  const lines = [];
  lines.push(`EcoHaven Solutions LLC — ${title}`);
  if (customer) lines.push(`For: ${customer.name}`);
  if (scheduledDate) {
    const dateLabel = new Date(`${scheduledDate}T00:00:00`).toLocaleDateString(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    });
    lines.push(`When: ${dateLabel}${timeRange ? `, ${timeRange}` : ''}`);
  } else {
    lines.push("When: we'll follow up to schedule");
  }
  if (customer && customer.address) lines.push(`Where: ${customer.address}, ${customer.city || ''} ${customer.state || ''}`.trim());
  if (notes) {
    lines.push('');
    lines.push(notes);
  }
  lines.push('');
  lines.push('Questions? Call/text 509-866-6388 or visit ecohavenpro.com');
  return lines.join('\n');
}

document.getElementById('btn-copy-job-text').addEventListener('click', async () => {
  const text = buildJobCopyText();
  const customerId = jobForm.elements.customer_id.value;
  const customer = customers.find((c) => c.id === Number(customerId));
  try {
    await navigator.clipboard.writeText(text);
  } catch (err) {
    // clipboard failed -- the text is still pre-filled in the texting app below
  }
  if (customer && customer.phone) {
    openTextCompose(customer.phone, text);
  } else {
    prompt('No phone number on file. Copy this text manually:', text);
  }
});

jobPhotoInput.addEventListener('change', () => {
  const file = jobPhotoInput.files[0];
  if (!file || !editingJobId) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      await window.api.jobPhotos.add(editingJobId, jobPhotoTypeSelect.value, reader.result);
      jobPhotoInput.value = '';
      renderJobPhotoGallery(editingJobId);
    } catch (err) {
      alert(err.message);
      jobPhotoInput.value = '';
    }
  };
  reader.readAsDataURL(file);
});

jobNextOccurrenceBtn.addEventListener('click', async () => {
  if (!editingJobId) return;
  const confirmed = confirm('Create the next occurrence of this recurring job?');
  if (!confirmed) return;
  await window.api.jobs.createNextOccurrence(editingJobId);
  closeJobDrawer();
  await loadJobs();
  alert('Next occurrence created — check the Schedule or Jobs tab.');
});

jobSendReminderBtn.addEventListener('click', async () => {
  if (!editingJobId) return;
  jobSendReminderBtn.disabled = true;
  jobSendReminderBtn.textContent = 'Sending…';
  const result = await window.api.email.sendJobReminder(editingJobId);
  jobSendReminderBtn.disabled = false;
  jobSendReminderBtn.textContent = 'Send reminder';
  alert(result.ok ? 'Reminder sent.' : `Couldn't send reminder: ${result.error}`);
});

jobRequestReviewBtn.addEventListener('click', async () => {
  if (!editingJobId) return;
  jobRequestReviewBtn.disabled = true;
  jobRequestReviewBtn.textContent = 'Sending…';
  const result = await window.api.email.sendReviewRequest(editingJobId);
  jobRequestReviewBtn.disabled = false;
  jobRequestReviewBtn.textContent = 'Request review';
  alert(result.ok ? 'Review request sent.' : `Couldn't send request: ${result.error}`);
});
jobOverlay.addEventListener('click', closeJobDrawer);
jobStatusFilter.addEventListener('change', renderJobs);

// ---- Seasonal batch job creation ----

const batchOverlay = document.getElementById('batch-overlay');
const batchDrawer = document.getElementById('batch-drawer');
const batchForm = document.getElementById('batch-form');
const batchCustomerListEl = document.getElementById('batch-customer-list');
const batchSelectAll = document.getElementById('batch-select-all');

function openBatchDrawer() {
  const eligibleCustomers = customers.filter((c) => !c.exclude_from_mass_comms);
  const excludedCount = customers.length - eligibleCustomers.length;

  if (eligibleCustomers.length === 0) {
    alert('Add some customers first, then you can batch-schedule jobs for them.');
    return;
  }
  batchForm.reset();
  batchCustomerListEl.innerHTML = eligibleCustomers
    .map(
      (c) => `
      <label class="batch-customer-row">
        <input type="checkbox" class="batch-customer-checkbox" value="${c.id}" />
        ${escapeHtml(c.name)}
      </label>`
    )
    .join('');
  document.getElementById('batch-excluded-note').textContent =
    excludedCount > 0 ? `${excludedCount} customer(s) opted out of mass communications and aren't shown here.` : '';
  batchSelectAll.checked = false;
  batchOverlay.hidden = false;
  batchDrawer.hidden = false;
}

function closeBatchDrawer() {
  batchOverlay.hidden = true;
  batchDrawer.hidden = true;
}

batchSelectAll.addEventListener('change', () => {
  document.querySelectorAll('.batch-customer-checkbox').forEach((cb) => {
    cb.checked = batchSelectAll.checked;
  });
});

batchForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(batchForm).entries());
  const customerIds = Array.from(document.querySelectorAll('.batch-customer-checkbox:checked')).map((cb) => Number(cb.value));

  if (!data.title.trim()) return;
  if (customerIds.length === 0) {
    alert('Select at least one customer.');
    return;
  }

  const submitBtn = batchForm.querySelector('button[type="submit"]');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Creating…';

  const createdJobs = await window.api.jobs.bulkCreate(customerIds, {
    title: data.title,
    scheduled_date: data.scheduled_date || null,
    description: data.description || null,
    repeat_interval: data.repeat_interval || 'none',
    status: 'scheduled',
  });

  const batchedCustomers = customers.filter((c) => customerIds.includes(c.id));

  // Auto-email anyone with an address on file; only the rest need the
  // copy-paste text list, since they've got no other automatic channel.
  let emailedCount = 0;
  const emailedCustomerIds = new Set();
  submitBtn.textContent = 'Emailing…';
  for (const job of createdJobs) {
    const customer = batchedCustomers.find((c) => c.id === job.customer_id);
    if (!customer || !customer.email) continue;
    const result = await window.api.email.sendJobReminder(job.id);
    if (result.ok) {
      emailedCount += 1;
      emailedCustomerIds.add(customer.id);
    }
  }

  submitBtn.disabled = false;
  submitBtn.textContent = 'Create jobs';

  const needsTextList = batchedCustomers.filter((c) => !emailedCustomerIds.has(c.id));
  closeBatchDrawer();
  await loadJobs();
  openBatchTextListDrawer(data.title, data.scheduled_date, needsTextList, emailedCount);
});

document.getElementById('btn-seasonal-batch').addEventListener('click', openBatchDrawer);
document.getElementById('btn-close-batch-drawer').addEventListener('click', closeBatchDrawer);
document.getElementById('btn-cancel-batch-drawer').addEventListener('click', closeBatchDrawer);
batchOverlay.addEventListener('click', closeBatchDrawer);

// ---- Copyable text list after a batch run ----

const batchTextOverlay = document.getElementById('batch-text-overlay');
const batchTextDrawer = document.getElementById('batch-text-drawer');
const batchTextMessage = document.getElementById('batch-text-message');
const batchTextCustomerList = document.getElementById('batch-text-customer-list');

function openBatchTextListDrawer(title, scheduledDate, needsTextList, emailedCount = 0) {
  document.getElementById('batch-text-title').textContent =
    emailedCount > 0 ? `Jobs created — ${emailedCount} emailed automatically` : 'Jobs created';

  const dateLabel = scheduledDate
    ? new Date(`${scheduledDate}T00:00:00`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
    : null;

  batchTextMessage.value = `Hi! Just a heads up, we have your "${title}" scheduled${dateLabel ? ` for ${dateLabel}` : ''}. Reply if you need to reschedule. — EcoHaven Solutions LLC, 509-866-6388`;

  if (needsTextList.length === 0) {
    batchTextCustomerList.innerHTML = '<div class="batch-customer-row">Everyone in this batch was emailed automatically — nothing left to text.</div>';
  } else {
    const withPhones = needsTextList.filter((c) => c.phone);
    batchTextCustomerList.innerHTML = withPhones.length
      ? withPhones.map((c) => `<div class="batch-customer-row">${escapeHtml(c.name)} — ${escapeHtml(c.phone)}</div>`).join('')
      : '<div class="batch-customer-row">No phone numbers on file for these customers.</div>';
  }

  batchTextOverlay.hidden = false;
  batchTextDrawer.hidden = false;
}

function closeBatchTextListDrawer() {
  batchTextOverlay.hidden = true;
  batchTextDrawer.hidden = true;
}

document.getElementById('btn-copy-batch-message').addEventListener('click', async () => {
  await navigator.clipboard.writeText(batchTextMessage.value);
  alert('Message copied.');
});

document.getElementById('btn-copy-batch-phones').addEventListener('click', async () => {
  const phones = Array.from(batchTextCustomerList.querySelectorAll('.batch-customer-row'))
    .map((row) => row.textContent.split('—').pop().trim())
    .filter((p) => p && p !== 'No phone numbers on file for these customers.');
  if (phones.length === 0) {
    alert('No phone numbers to copy.');
    return;
  }
  await navigator.clipboard.writeText(phones.join('\n'));
  alert('Phone numbers copied, one per line.');
});

document.getElementById('btn-close-batch-text-drawer').addEventListener('click', closeBatchTextListDrawer);
document.getElementById('btn-done-batch-text').addEventListener('click', closeBatchTextListDrawer);
batchTextOverlay.addEventListener('click', closeBatchTextListDrawer);

// ===================== Schedule (weekly view, home tab) =====================

const weekGridEl = document.getElementById('week-grid');
const weekRangeLabel = document.getElementById('week-range-label');

function startOfWeek(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - d.getDay()); // back up to Sunday
  return d;
}

let currentWeekStart = startOfWeek(new Date());

function dateStr(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isSameDate(a, b) {
  return dateStr(a) === dateStr(b);
}

function renderWeekView() {
  if (!weekGridEl) return;
  const today = new Date();
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(currentWeekStart);
    d.setDate(d.getDate() + i);
    return d;
  });

  weekRangeLabel.textContent = `${days[0].toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${days[6].toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;

  weekGridEl.innerHTML = '';
  for (const day of days) {
    const dayJobs = jobs
      .filter((j) => j.scheduled_date === dateStr(day))
      .sort((a, b) => (a.scheduled_time || '').localeCompare(b.scheduled_time || ''));

    const col = document.createElement('div');
    col.className = 'week-day' + (isSameDate(day, today) ? ' is-today' : '');

    const header = document.createElement('div');
    header.className = 'week-day-header';
    header.textContent = day.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    col.appendChild(header);

    const body = document.createElement('div');
    body.className = 'week-day-body';

    if (dayJobs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'week-day-empty';
      empty.textContent = '—';
      body.appendChild(empty);
    } else {
      for (const job of dayJobs) {
        const card = document.createElement('div');
        card.className = `week-job-card status-${job.status}`;
        card.innerHTML = `
          <div class="wjc-time">${formatTimeRange(job.scheduled_time, job.scheduled_time_end) || 'No time set'}</div>
          <div class="wjc-title">${escapeHtml(job.title)}</div>
          <div class="wjc-customer">${escapeHtml(job.customer_name)}</div>
        `;
        card.addEventListener('click', () => openJobDrawer(job));
        body.appendChild(card);
      }
    }

    col.appendChild(body);
    weekGridEl.appendChild(col);
  }
}

document.getElementById('btn-week-prev').addEventListener('click', () => {
  currentWeekStart.setDate(currentWeekStart.getDate() - 7);
  renderWeekView();
});

document.getElementById('btn-week-next').addEventListener('click', () => {
  currentWeekStart.setDate(currentWeekStart.getDate() + 7);
  renderWeekView();
});

document.getElementById('btn-week-today').addEventListener('click', () => {
  currentWeekStart = startOfWeek(new Date());
  renderWeekView();
});

document.getElementById('btn-new-job-from-schedule').addEventListener('click', () => {
  if (customers.length === 0) {
    alert('Add a customer first, then you can schedule a job for them.');
    return;
  }
  openJobDrawer();
});

// ===================== Quotes =====================

const quoteRowsEl = document.getElementById('quote-rows');
const quoteEmptyEl = document.getElementById('quote-empty-state');
const quoteCountEl = document.getElementById('quote-count');
const quoteStatusFilter = document.getElementById('quote-status-filter');

const quoteOverlay = document.getElementById('quote-overlay');
const quoteDrawer = document.getElementById('quote-drawer');
const quoteForm = document.getElementById('quote-form');
const quoteDrawerTitle = document.getElementById('quote-drawer-title');
const quoteDrawerIdTag = document.getElementById('quote-drawer-id-tag');
const quoteDeleteBtn = document.getElementById('btn-delete-quote');
const quoteConvertBtn = document.getElementById('btn-convert-quote');
const quoteEmailBtn = document.getElementById('btn-email-quote');
const quoteTextBtn = document.getElementById('btn-text-quote');
const quoteCustomerSelect = document.getElementById('quote-customer-select');
const lineItemRowsEl = document.getElementById('line-item-rows');
const quoteTotalDisplay = document.getElementById('quote-total-display');

function populateQuoteCustomerSelect() {
  const current = quoteCustomerSelect.value;
  quoteCustomerSelect.innerHTML = customers
    .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join('');
  if (current) quoteCustomerSelect.value = current;
}

async function loadQuotes() {
  quotes = await window.api.quotes.list();
  renderQuotes();
}

function formatCurrency(amount) {
  const n = Number(amount || 0);
  const text = `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return n < 0 ? `-${text}` : text;
}

function renderQuotes() {
  const statusQuery = quoteStatusFilter.value;
  const filtered = statusQuery ? quotes.filter((q) => q.status === statusQuery) : quotes;

  quoteCountEl.textContent = `${quotes.length} on file`;
  quoteRowsEl.innerHTML = '';

  if (filtered.length === 0) {
    quoteEmptyEl.hidden = false;
    return;
  }
  quoteEmptyEl.hidden = true;

  for (const q of filtered) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td onclick="event.stopPropagation()"><input type="checkbox" class="quote-select-checkbox" value="${q.id}" style="width:auto;" ${selectedQuoteIds.has(q.id) ? 'checked' : ''} /></td>
      <td class="cell-id">E-${q.number}</td>
      <td>${escapeHtml(q.customer_name)}</td>
      <td class="cell-name">${escapeHtml(q.title)}</td>
      <td>${formatCurrency(q.total)}</td>
      <td><span class="badge badge-${q.status}">${QUOTE_STATUS_LABELS[q.status] || q.status}</span></td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', async () => {
      const full = await window.api.quotes.get(q.id);
      openQuoteDrawer(full);
    });
    tr.querySelector('.quote-select-checkbox').addEventListener('change', (e) => {
      if (e.target.checked) selectedQuoteIds.add(q.id);
      else selectedQuoteIds.delete(q.id);
      updateDeleteSelectedButton('quote', selectedQuoteIds);
    });
    quoteRowsEl.appendChild(tr);
  }
}

const selectedQuoteIds = new Set();

document.getElementById('quote-select-all').addEventListener('change', (e) => {
  document.querySelectorAll('.quote-select-checkbox').forEach((cb) => {
    cb.checked = e.target.checked;
    const id = Number(cb.value);
    if (e.target.checked) selectedQuoteIds.add(id);
    else selectedQuoteIds.delete(id);
  });
  updateDeleteSelectedButton('quote', selectedQuoteIds);
});

document.getElementById('btn-delete-selected-quotes').addEventListener('click', async () => {
  const count = selectedQuoteIds.size;
  if (!confirm(`Delete ${count} estimate(s)? This can't be undone.`)) return;

  const btn = document.getElementById('btn-delete-selected-quotes');
  btn.disabled = true;
  btn.textContent = 'Deleting…';

  for (const id of selectedQuoteIds) {
    await window.api.quotes.delete(id);
  }
  selectedQuoteIds.clear();
  btn.disabled = false;

  await loadQuotes();
});

// DISCOUNT-PATCH: a discount is stored as an ordinary line item with a
// NEGATIVE price (so subtotal/tax/total, reports, Stripe and recurring
// invoices all keep working with no database change). In the editor it is
// shown as a "$ or %" row so you never have to type a minus sign.
function isDiscountRow(row) {
  return row.classList.contains('li-discount');
}

function discountRowAmount(row, grossBase) {
  const value = Math.max(0, parseFloat(row.querySelector('.li-disc-value').value) || 0);
  if (row.querySelector('.li-disc-type').value === 'percent') {
    return Math.round(grossBase * (Math.min(value, 100) / 100) * 100) / 100;
  }
  return value;
}

function lineItemRowsSummary(container) {
  const rows = Array.from(container.querySelectorAll('.line-item-row'));
  const gross = rows.filter((r) => !isDiscountRow(r)).reduce((sum, row) => {
    const qty = parseFloat(row.querySelector('.li-qty').value) || 0;
    const price = parseFloat(row.querySelector('.li-price').value) || 0;
    return sum + qty * price;
  }, 0);
  let discount = 0;
  rows.filter(isDiscountRow).forEach((row) => {
    const amt = discountRowAmount(row, gross);
    discount += amt;
    const hint = row.querySelector('.li-disc-hint');
    if (hint) hint.textContent = amt ? `Takes off ${formatCurrency(amt)}` : '';
  });
  return { gross, discount, net: gross - discount };
}

function createDiscountRow(item, onChange) {
  const row = document.createElement('div');
  row.className = 'line-item-row li-discount';
  const stored = Math.abs((Number(item.unit_price) || 0) * (Number(item.quantity) || 1));
  const startValue = item.discount_value !== undefined ? item.discount_value : (stored || '');
  row.innerHTML = `
    <div class="li-main-row">
      <input type="text" class="li-desc" placeholder="Discount name" value="${escapeHtml(item.description || 'Discount')}" />
      <select class="li-disc-type" aria-label="Discount type"><option value="amount">$</option><option value="percent">%</option></select>
      <input type="number" class="li-disc-value" min="0" step="0.01" inputmode="decimal" placeholder="0" value="${startValue}" />
      <button type="button" class="line-item-remove" aria-label="Remove discount">&times;</button>
    </div>
    <input type="text" class="li-notes" placeholder="Reason (optional) — e.g. repeat customer, referral" value="${escapeHtml(item.notes || '')}" />
    <div class="li-disc-hint"></div>
  `;
  if (item.discount_type === 'percent') row.querySelector('.li-disc-type').value = 'percent';
  row.querySelector('.li-disc-value').addEventListener('input', onChange);
  row.querySelector('.li-disc-type').addEventListener('change', onChange);
  row.querySelector('.line-item-remove').addEventListener('click', () => {
    row.remove();
    onChange();
  });
  return row;
}

function createLineItemRow(item, onChange) {
  if (item.discount || Number(item.unit_price) < 0) {
    return createDiscountRow(item, onChange);
  }
  lineItemCounter += 1;
  const row = document.createElement('div');
  row.className = 'line-item-row';
  row.innerHTML = `
    <div class="li-main-row">
      <input type="text" class="li-desc" placeholder="Description" value="${escapeHtml(item.description || '')}" />
      <input type="number" class="li-qty" min="0" step="any" value="${item.quantity ?? 1}" />
      <input type="number" class="li-price" min="0" step="0.01" value="${item.unit_price ?? 0}" />
      <button type="button" class="line-item-remove" aria-label="Remove item">&times;</button>
    </div>
    <input type="text" class="li-notes" placeholder="Details (optional) — e.g. brand, model, specifics" value="${escapeHtml(item.notes || '')}" />
  `;

  row.querySelector('.li-qty').addEventListener('input', onChange);
  row.querySelector('.li-price').addEventListener('input', onChange);
  row.querySelector('.line-item-remove').addEventListener('click', () => {
    row.remove();
    onChange();
  });

  return row;
}

function collectLineItemsFrom(container) {
  const { gross } = lineItemRowsSummary(container);
  return Array.from(container.querySelectorAll('.line-item-row'))
    .map((row) => {
      if (isDiscountRow(row)) {
        const amt = discountRowAmount(row, gross);
        if (!amt) return null; // empty discount row -- skip it
        const isPercent = row.querySelector('.li-disc-type').value === 'percent';
        let desc = row.querySelector('.li-desc').value.trim() || 'Discount';
        if (isPercent && !desc.includes('%')) {
          desc += ` (${parseFloat(row.querySelector('.li-disc-value').value) || 0}%)`;
        }
        return { description: desc, quantity: 1, unit_price: -amt, notes: row.querySelector('.li-notes').value.trim() };
      }
      return {
        description: row.querySelector('.li-desc').value.trim(),
        quantity: parseFloat(row.querySelector('.li-qty').value) || 0,
        unit_price: parseFloat(row.querySelector('.li-price').value) || 0,
        notes: row.querySelector('.li-notes').value.trim(),
      };
    })
    // Only drop rows that are completely untouched (no description AND no
    // price) -- e.g. a spare "+ Add item" row nobody filled in.
    .filter((item) => item && (item.description || item.unit_price));
}

// Used for the live running total: counts every row's quantity × price as you
// type, even before a description is entered. collectLineItemsFrom (above) is
// only for the actual save, where blank rows should be skipped.
function sumLineItemsFrom(container) {
  // Net amount: item total minus any discount rows.
  return lineItemRowsSummary(container).net;
}

function addLineItemRow(item = {}) {
  lineItemRowsEl.appendChild(createLineItemRow(item, updateQuoteTotal));
}

function collectLineItems() {
  return collectLineItemsFrom(lineItemRowsEl);
}

function updateQuoteTotal() {
  const { gross, discount, net } = lineItemRowsSummary(lineItemRowsEl);
  const rate = parseFloat(quoteForm.elements.tax_rate.value) || 0;
  const tax = net * (rate / 100);
  document.getElementById('quote-subtotal-display').textContent = formatCurrency(gross);
  document.getElementById('quote-discount-row').hidden = !discount;
  document.getElementById('quote-discount-display').textContent = formatCurrency(-discount);
  document.getElementById('quote-tax-display').textContent = formatCurrency(tax);
  quoteTotalDisplay.textContent = formatCurrency(net + tax);
}

function openQuoteDrawer(quote = null) {
  editingQuoteId = quote ? quote.id : null;
  quoteForm.reset();
  populateQuoteCustomerSelect();
  lineItemRowsEl.innerHTML = '';

  if (quote) {
    quoteDrawerTitle.textContent = 'Edit estimate';
    quoteDrawerIdTag.textContent = `E-${quote.number}`;
    currentQuoteNumber = quote.number;
    quoteDeleteBtn.hidden = false;
    quoteConvertBtn.hidden = !!quote.job_id;
    const customer = customers.find((c) => c.id === quote.customer_id);
    quoteEmailBtn.hidden = !(customer && customer.email);
    quoteTextBtn.hidden = !(customer && customer.phone && twilioEnabled);
    quoteForm.elements.customer_id.value = quote.customer_id;
    quoteForm.elements.title.value = quote.title || '';
    quoteForm.elements.status.value = quote.status || 'draft';
    quoteForm.elements.tax_rate.value = quote.tax_rate || 0;
    quoteForm.elements.notes.value = quote.notes || '';
    (quote.items && quote.items.length ? quote.items : [{}]).forEach(addLineItemRow);
  } else {
    quoteDrawerTitle.textContent = 'New estimate';
    quoteDrawerIdTag.textContent = 'NEW';
    quoteDeleteBtn.hidden = true;
    quoteConvertBtn.hidden = true;
    quoteEmailBtn.hidden = true;
    quoteTextBtn.hidden = true;
    currentQuoteNumber = null;
    quoteForm.elements.tax_rate.value = defaultTaxRate;
    addLineItemRow();
  }

  updateQuoteTotal();
  renderQuoteAttachments(editingQuoteId);
  quoteOverlay.hidden = false;
  quoteDrawer.hidden = false;
}

function closeQuoteDrawer() {
  quoteOverlay.hidden = true;
  quoteDrawer.hidden = true;
  editingQuoteId = null;
}

function buildQuoteDataFromForm() {
  const data = Object.fromEntries(new FormData(quoteForm).entries());
  data.items = collectLineItems();
  return data;
}

async function saveCurrentQuote() {
  const data = buildQuoteDataFromForm();
  if (!data.title.trim() || !data.customer_id) return false;

  if (editingQuoteId) {
    await window.api.quotes.update(editingQuoteId, data);
  } else {
    const created = await window.api.quotes.create(data);
    editingQuoteId = created.id;
  }
  return true;
}

// QUOTE-ATTACH-PATCH ---- estimate attachments ----
const quoteAttachmentInput = document.getElementById('quote-attachment-input');
const quoteAttachmentList = document.getElementById('quote-attachment-list');
const QUOTE_ATTACHMENT_MAX_FILES = 15;
const QUOTE_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function renderQuoteAttachments(quoteId) {
  quoteAttachmentList.innerHTML = '';
  if (!quoteId) return;
  let rows;
  try {
    rows = await window.api.quoteAttachments.list(quoteId);
  } catch (err) {
    quoteAttachmentList.innerHTML = '<p class="empty-sub">Attachments aren\'t set up yet -- run the add_quote_attachments.sql step in Supabase.</p>';
    return;
  }
  if (quoteId !== editingQuoteId) return; // drawer moved on while loading
  for (const att of rows) {
    const ext = ((att.name || '').split('.').pop() || 'file').slice(0, 4);
    const row = document.createElement('div');
    row.className = 'attachment-row';
    row.innerHTML = `
      <span class="attachment-ext">${escapeHtml(ext)}</span>
      <a href="${escapeHtml(att.file_url)}" target="_blank" rel="noopener">${escapeHtml(att.name || 'Attachment')}</a>
      <span class="attachment-size">${formatFileSize(att.size_bytes)}</span>
      <button type="button" class="attachment-remove" aria-label="Remove attachment">&times;</button>
    `;
    row.querySelector('.attachment-remove').addEventListener('click', async () => {
      if (!confirm(`Remove "${att.name || 'this attachment'}" from the estimate?`)) return;
      try {
        await window.api.quoteAttachments.delete(att.id, quoteId);
      } catch (err) {
        alert(err.message);
      }
      renderQuoteAttachments(quoteId);
    });
    quoteAttachmentList.appendChild(row);
  }
}

quoteAttachmentInput.addEventListener('change', async () => {
  const files = Array.from(quoteAttachmentInput.files || []);
  quoteAttachmentInput.value = '';
  if (!files.length) return;

  // A brand-new estimate has to be saved once before files can be attached to it.
  if (!editingQuoteId) {
    const saved = await saveCurrentQuote();
    if (!saved) {
      alert('Pick a customer and enter an estimate title first, then add attachments.');
      return;
    }
    await loadQuotes();
  }
  const quoteId = editingQuoteId;

  let existing = [];
  try {
    existing = await window.api.quoteAttachments.list(quoteId);
  } catch (err) {
    alert('Attachments aren\'t set up yet -- run the add_quote_attachments.sql step in Supabase first.');
    return;
  }
  const room = QUOTE_ATTACHMENT_MAX_FILES - existing.length;
  if (room <= 0) {
    alert(`This estimate already has the max of ${QUOTE_ATTACHMENT_MAX_FILES} attachments. Remove one first.`);
    return;
  }
  const toUpload = files.slice(0, room);
  if (files.length > toUpload.length) {
    alert(`Only ${room} more file${room === 1 ? '' : 's'} can be added (${QUOTE_ATTACHMENT_MAX_FILES} max) -- the rest weren't uploaded.`);
  }

  for (const file of toUpload) {
    if (file.size > QUOTE_ATTACHMENT_MAX_BYTES) {
      alert(`"${file.name}" is over 20 MB and was skipped.`);
      continue;
    }
    try {
      await window.api.quoteAttachments.add(quoteId, file);
    } catch (err) {
      alert(`Couldn't upload "${file.name}": ${err.message}`);
    }
  }
  renderQuoteAttachments(quoteId);
});

quoteForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const saved = await saveCurrentQuote();
  if (!saved) return;

  closeQuoteDrawer();
  await loadQuotes();
});

quoteDeleteBtn.addEventListener('click', async () => {
  if (!editingQuoteId) return;
  const confirmed = confirm('Delete this estimate? This cannot be undone.');
  if (!confirmed) return;

  await window.api.quotes.delete(editingQuoteId);
  closeQuoteDrawer();
  await loadQuotes();
});

quoteConvertBtn.addEventListener('click', async () => {
  if (!editingQuoteId) return;
  const confirmed = confirm('Create a job from this estimate? The new job will open so you can set its date, time, and crew.');
  if (!confirmed) return;

  const button = quoteConvertBtn;
  button.disabled = true;
  try {
    await saveCurrentQuote();
    const job = await window.api.quotes.convertToJob(editingQuoteId, {});
    closeQuoteDrawer();
    await loadQuotes();
    await loadJobs();
    await openJobDrawer(job);
  } catch (error) {
    alert(error && error.message ? error.message : 'Could not create the job.');
  } finally {
    button.disabled = false;
  }
});

// VIEW-LINK-TEXT: estimate/invoice texts are a short message + a link to quote-page/view.html
const VIEW_PAGE_BASE = 'https://ecohaven-solutions.github.io/jobber-clone-4/quote-page/view.html';
function viewLinkFirstName(customer) {
  if (!customer || !customer.name) return 'there';
  const full = String(customer.name).trim();
  return /llc|inc\b|corp|company|\bco\b|&|\band\b/i.test(full) ? full : full.split(/\s+/)[0];
}
// Returns the private link code for a saved estimate/invoice, making one if it has none yet.
async function ensureViewToken(table, id, cached) {
  if (cached) return cached;
  const got = await sb.from(table).select('public_token').eq('id', id).single();
  if (!got.error && got.data && got.data.public_token) return got.data.public_token;
  if (got.error) throw new Error(table === 'invoices'
    ? 'Invoices are missing their link code. Run add_invoice_token.sql in Supabase first.'
    : got.error.message);
  const fresh = crypto.randomUUID();
  const upd = await sb.from(table).update({ public_token: fresh }).eq('id', id);
  if (upd.error) throw new Error(upd.error.message);
  return fresh;
}

async function buildQuoteCopyText() {
  const customer = customers.find((c) => c.id === Number(quoteForm.elements.customer_id.value));
  const saved = await saveCurrentQuote(); // the page shows what's saved, so save first
  if (!saved || !editingQuoteId) throw new Error('Add a title and choose a customer first.');
  const q = quotes.find((x) => String(x.id) === String(editingQuoteId));
  const token = await ensureViewToken('quotes', editingQuoteId, q && q.public_token);
  if (q) q.public_token = token;
  return `Hi ${viewLinkFirstName(customer)}, thank you for the opportunity! Here's your estimate from EcoHaven Solutions LLC, with a button to accept it online:\n${VIEW_PAGE_BASE}?t=${token}`;
}

document.getElementById('btn-copy-quote-text').addEventListener('click', async () => {
  let text;
  try {
    text = await buildQuoteCopyText();
  } catch (err) {
    if (err.message !== 'Cancelled') alert(err.message || err);
    return;
  }
  const customerId = quoteForm.elements.customer_id.value;
  const customer = customers.find((c) => c.id === Number(customerId));
  try {
    await navigator.clipboard.writeText(text);
  } catch (err) {
    // clipboard failed -- the text is still pre-filled in the texting app below
  }
  if (customer && customer.phone) {
    openTextCompose(customer.phone, text);
  } else {
    prompt('No phone number on file. Copy this text manually:', text);
  }
});

quoteEmailBtn.addEventListener('click', async () => {
  if (!editingQuoteId) return;
  quoteEmailBtn.disabled = true;
  quoteEmailBtn.textContent = 'Saving…';
  await saveCurrentQuote();
  quoteEmailBtn.textContent = 'Sending…';
  const result = await window.api.email.sendEstimate(editingQuoteId);
  quoteEmailBtn.disabled = false;
  quoteEmailBtn.textContent = 'Email to customer';
  if (result.ok) {
    alert('Estimate emailed to the customer.');
    await loadQuotes();
  } else {
    alert(`Couldn't send email: ${result.error}`);
  }
});

quoteTextBtn.addEventListener('click', async () => {
  if (!editingQuoteId) return;
  quoteTextBtn.disabled = true;
  quoteTextBtn.textContent = 'Saving…';
  await saveCurrentQuote();
  quoteTextBtn.textContent = 'Texting…';
  const result = await window.api.sms.sendEstimateText(editingQuoteId);
  quoteTextBtn.disabled = false;
  quoteTextBtn.textContent = 'Text estimate';
  if (result.ok) {
    alert('Estimate texted to the customer.');
    await loadQuotes();
  } else {
    alert(`Couldn't send text: ${result.error}`);
  }
});

document.getElementById('btn-new-quote').addEventListener('click', () => {
  if (customers.length === 0) {
    alert('Add a customer first, then you can build an estimate for them.');
    return;
  }
  openQuoteDrawer();
});
document.getElementById('btn-close-quote-drawer').addEventListener('click', closeQuoteDrawer);
document.getElementById('btn-cancel-quote-drawer').addEventListener('click', closeQuoteDrawer);
document.getElementById('btn-add-line-item').addEventListener('click', () => addLineItemRow());
document.getElementById('btn-add-quote-discount').addEventListener('click', () => {
  addLineItemRow({ discount: true, description: 'Discount' });
  const valueInput = lineItemRowsEl.lastElementChild.querySelector('.li-disc-value');
  if (valueInput) valueInput.focus();
});
document.getElementById('quote-tax-rate').addEventListener('input', updateQuoteTotal);
quoteOverlay.addEventListener('click', closeQuoteDrawer);
quoteStatusFilter.addEventListener('change', renderQuotes);

// ===================== Invoices =====================

const invoiceRowsEl = document.getElementById('invoice-rows');
const invoiceEmptyEl = document.getElementById('invoice-empty-state');
const invoiceCountEl = document.getElementById('invoice-count');
const invoiceStatusFilter = document.getElementById('invoice-status-filter');

const invoiceOverlay = document.getElementById('invoice-overlay');
const invoiceDrawer = document.getElementById('invoice-drawer');
const invoiceForm = document.getElementById('invoice-form');
const invoiceDrawerTitle = document.getElementById('invoice-drawer-title');
const invoiceDrawerIdTag = document.getElementById('invoice-drawer-id-tag');
const invoiceDeleteBtn = document.getElementById('btn-delete-invoice');
const invoiceEmailBtn = document.getElementById('btn-email-invoice');
const invoicePaymentLinkBtn = document.getElementById('btn-create-payment-link');
const invoicePaymentLinkWrap = document.getElementById('invoice-payment-link-wrap');
const invoicePaymentLinkDisplay = document.getElementById('invoice-payment-link-display');
const invoiceCustomerSelect = document.getElementById('invoice-customer-select');
const invoiceJobSelect = document.getElementById('invoice-job-select');
const invoiceLineItemRowsEl = document.getElementById('invoice-line-item-rows');
const invoiceTotalDisplay = document.getElementById('invoice-total-display');
const invoicePhotoInput = document.getElementById('invoice-photo-input');
const invoicePhotoGallery = document.getElementById('invoice-photo-gallery');

const INVOICE_PHOTO_LIMIT = 10;

function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

invoicePhotoInput.addEventListener('change', async () => {
  const files = Array.from(invoicePhotoInput.files || []);
  if (!files.length || !editingInvoiceId) return;

  const existing = await window.api.invoicePhotos.list(editingInvoiceId);
  const remaining = INVOICE_PHOTO_LIMIT - existing.length;
  if (remaining <= 0) {
    alert(`This invoice already has the max of ${INVOICE_PHOTO_LIMIT} photos. Remove one before adding another.`);
    invoicePhotoInput.value = '';
    return;
  }

  const toUpload = files.slice(0, remaining);
  if (files.length > toUpload.length) {
    alert(`Only ${remaining} more photo${remaining === 1 ? '' : 's'} can be added (${INVOICE_PHOTO_LIMIT} max per invoice) -- the rest weren't uploaded.`);
  }

  try {
    for (const file of toUpload) {
      const dataUrl = await readFileAsDataURL(file);
      await window.api.invoicePhotos.add(editingInvoiceId, dataUrl);
    }
  } catch (err) {
    alert(err.message);
  }
  invoicePhotoInput.value = '';
  renderInvoicePhotoGallery(editingInvoiceId);
});

function populateInvoiceCustomerSelect() {
  const current = invoiceCustomerSelect.value;
  invoiceCustomerSelect.innerHTML = customers
    .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join('');
  if (current) invoiceCustomerSelect.value = current;
}

function populateInvoiceJobSelect() {
  const current = invoiceJobSelect.value;
  invoiceJobSelect.innerHTML =
    '<option value="">No linked job</option>' +
    jobs
      .map((j) => `<option value="${j.id}">J-${String(j.id).padStart(4, '0')} — ${escapeHtml(j.title)} (${escapeHtml(j.customer_name)})</option>`)
      .join('');
  if (current) invoiceJobSelect.value = current;
}

invoiceJobSelect.addEventListener('change', async () => {
  // Only auto-fill for a brand-new invoice, and only if nothing's been
  // typed in yet -- never overwrite something the user already entered.
  if (editingInvoiceId || !invoiceJobSelect.value) return;

  const job = jobs.find((j) => j.id === Number(invoiceJobSelect.value));
  if (!job) return;

  if (!invoiceForm.elements.title.value.trim()) {
    invoiceForm.elements.title.value = job.title;
  }

  const existingItems = collectLineItemsFrom(invoiceLineItemRowsEl);
  if (existingItems.length === 0) {
    const fullJob = await window.api.jobs.get(job.id);
    invoiceLineItemRowsEl.innerHTML = '';
    if (fullJob.items && fullJob.items.length) {
      fullJob.items.forEach(addInvoiceLineItemRow);
    } else {
      addInvoiceLineItemRow({ description: job.title, quantity: 1, unit_price: 0 });
    }
    updateInvoiceTotal();
  }
});

async function loadInvoices() {
  invoices = await window.api.invoices.list();
  renderInvoices();
}

function renderInvoices() {
  const statusQuery = invoiceStatusFilter.value;
  const filtered = statusQuery ? invoices.filter((i) => i.status === statusQuery) : invoices;

  invoiceCountEl.textContent = `${invoices.length} on file`;
  invoiceRowsEl.innerHTML = '';

  if (filtered.length === 0) {
    invoiceEmptyEl.hidden = false;
    return;
  }
  invoiceEmptyEl.hidden = true;

  for (const inv of filtered) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td onclick="event.stopPropagation()"><input type="checkbox" class="invoice-select-checkbox" value="${inv.id}" style="width:auto;" ${selectedInvoiceIds.has(inv.id) ? 'checked' : ''} /></td>
      <td class="cell-id">I-${inv.number}</td>
      <td>${escapeHtml(inv.customer_name)}</td>
      <td class="cell-name">${escapeHtml(inv.title)}</td>
      <td>${inv.due_date || '—'}</td>
      <td>${formatCurrency(inv.total)}</td>
      <td><span class="badge badge-${inv.status}">${INVOICE_STATUS_LABELS[inv.status] || inv.status}</span></td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', async () => {
      const full = await window.api.invoices.get(inv.id);
      openInvoiceDrawer(full);
    });
    tr.querySelector('.invoice-select-checkbox').addEventListener('change', (e) => {
      if (e.target.checked) selectedInvoiceIds.add(inv.id);
      else selectedInvoiceIds.delete(inv.id);
      updateDeleteSelectedButton('invoice', selectedInvoiceIds);
    });
    invoiceRowsEl.appendChild(tr);
  }
}

const selectedInvoiceIds = new Set();

document.getElementById('invoice-select-all').addEventListener('change', (e) => {
  document.querySelectorAll('.invoice-select-checkbox').forEach((cb) => {
    cb.checked = e.target.checked;
    const id = Number(cb.value);
    if (e.target.checked) selectedInvoiceIds.add(id);
    else selectedInvoiceIds.delete(id);
  });
  updateDeleteSelectedButton('invoice', selectedInvoiceIds);
});

document.getElementById('btn-delete-selected-invoices').addEventListener('click', async () => {
  const count = selectedInvoiceIds.size;
  if (!confirm(`Delete ${count} invoice(s)? This can't be undone.`)) return;

  const btn = document.getElementById('btn-delete-selected-invoices');
  btn.disabled = true;
  btn.textContent = 'Deleting…';

  for (const id of selectedInvoiceIds) {
    await window.api.invoices.delete(id);
  }
  selectedInvoiceIds.clear();
  btn.disabled = false;

  await loadInvoices();
});

function addInvoiceLineItemRow(item = {}) {
  invoiceLineItemRowsEl.appendChild(createLineItemRow(item, updateInvoiceTotal));
}

function updateInvoiceTotal() {
  const { gross, discount, net } = lineItemRowsSummary(invoiceLineItemRowsEl);
  const rate = parseFloat(invoiceForm.elements.tax_rate.value) || 0;
  const tax = net * (rate / 100);
  document.getElementById('invoice-subtotal-display').textContent = formatCurrency(gross);
  document.getElementById('invoice-discount-row').hidden = !discount;
  document.getElementById('invoice-discount-display').textContent = formatCurrency(-discount);
  document.getElementById('invoice-tax-display').textContent = formatCurrency(tax);
  invoiceTotalDisplay.textContent = formatCurrency(net + tax);
}

function updateRecurringInvoiceFieldsVisibility() {
  const isRecurring = invoiceForm.elements.recurring_interval.value !== 'none';
  document.getElementById('invoice-next-date-wrap').hidden = !isRecurring;
  document.getElementById('invoice-recurring-hint').hidden = !isRecurring;
  if (isRecurring && !invoiceForm.elements.next_invoice_date.value) {
    invoiceForm.elements.next_invoice_date.value = dateStr(new Date());
  }
}

document.getElementById('invoice-recurring-interval').addEventListener('change', updateRecurringInvoiceFieldsVisibility);

async function renderInvoicePhotoGallery(invoiceId) {
  invoicePhotoGallery.innerHTML = '';
  if (!invoiceId) return;
  const photos = await window.api.invoicePhotos.list(invoiceId);
  for (const photo of photos) {
    const item = document.createElement('div');
    item.className = 'photo-gallery-item';
    item.innerHTML = `
      <img src="${receiptUrl(photo.filename)}" />
      <button type="button" class="photo-remove" aria-label="Remove photo">&times;</button>
    `;
    item.querySelector('.photo-remove').addEventListener('click', async () => {
      await window.api.invoicePhotos.delete(photo.id, invoiceId);
      renderInvoicePhotoGallery(invoiceId);
    });
    invoicePhotoGallery.appendChild(item);
  }
}

function openInvoiceDrawer(invoice = null, fromJob = null) {
  editingInvoiceId = invoice ? invoice.id : null;
  invoiceForm.reset();
  populateInvoiceCustomerSelect();
  populateInvoiceJobSelect();
  invoiceLineItemRowsEl.innerHTML = '';
  invoicePhotoGallery.innerHTML = '';

  if (invoice) {
    invoiceDrawerTitle.textContent = 'Edit invoice';
    invoiceDrawerIdTag.textContent = `I-${invoice.number}`;
    currentInvoiceNumber = invoice.number;
    invoiceDeleteBtn.hidden = false;
    const customer = customers.find((c) => c.id === invoice.customer_id);
    invoiceEmailBtn.hidden = !(customer && customer.email);
    invoicePaymentLinkBtn.hidden = false;
    invoicePaymentLinkBtn.textContent = invoice.payment_link_url ? 'Regenerate payment link' : 'Create payment link';
    if (invoice.payment_link_url) {
      invoicePaymentLinkDisplay.value = invoice.payment_link_url;
      invoicePaymentLinkWrap.hidden = false;
    } else {
      invoicePaymentLinkWrap.hidden = true;
    }
    invoiceForm.elements.customer_id.value = invoice.customer_id;
    invoiceForm.elements.job_id.value = invoice.job_id || '';
    invoiceForm.elements.title.value = invoice.title || '';
    invoiceForm.elements.due_date.value = invoice.due_date || '';
    invoiceForm.elements.status.value = invoice.status || 'unpaid';
    invoiceForm.elements.tax_rate.value = invoice.tax_rate || 0;
    invoiceForm.elements.notes.value = invoice.notes || '';
    invoiceForm.elements.recurring_interval.value = invoice.recurring_interval || 'none';
    invoiceForm.elements.next_invoice_date.value = invoice.next_invoice_date || '';
    invoiceForm.elements.auto_charge.checked = !!invoice.auto_charge;
    currentInvoiceForAutoCharge = invoice;
    updateRecurringInvoiceFieldsVisibility();
    (invoice.items && invoice.items.length ? invoice.items : [{}]).forEach(addInvoiceLineItemRow);
    renderInvoicePhotoGallery(invoice.id);
  } else {
    invoiceDrawerTitle.textContent = 'New invoice';
    invoiceDrawerIdTag.textContent = 'NEW';
    invoiceDeleteBtn.hidden = true;
    invoiceEmailBtn.hidden = true;
    invoicePaymentLinkBtn.hidden = true;
    invoicePaymentLinkWrap.hidden = true;
    currentInvoiceNumber = null;
    currentInvoiceForAutoCharge = null;
    invoiceForm.elements.auto_charge.checked = false;
    invoiceForm.elements.tax_rate.value = defaultTaxRate;
    updateRecurringInvoiceFieldsVisibility();
    if (fromJob) {
      invoiceForm.elements.customer_id.value = fromJob.customer_id;
      invoiceForm.elements.job_id.value = fromJob.id;
      invoiceForm.elements.title.value = fromJob.title;
      if (fromJob.items && fromJob.items.length) {
        fromJob.items.forEach(addInvoiceLineItemRow);
      } else {
        addInvoiceLineItemRow({ description: fromJob.title, quantity: 1, unit_price: 0 });
      }
    } else {
      addInvoiceLineItemRow();
    }
  }

  updateInvoiceTotal();
  refreshInvoiceAutoChargeHint();
  invoiceOverlay.hidden = false;
  invoiceDrawer.hidden = false;
}

function closeInvoiceDrawer() {
  invoiceOverlay.hidden = true;
  invoiceDrawer.hidden = true;
  editingInvoiceId = null;
}

function buildInvoiceDataFromForm() {
  const data = Object.fromEntries(new FormData(invoiceForm).entries());
  data.items = collectLineItemsFrom(invoiceLineItemRowsEl);
  data.auto_charge = !!invoiceForm.elements.auto_charge.checked; // AUTOPAY-PATCH
  return data;
}

async function saveCurrentInvoice() {
  const data = buildInvoiceDataFromForm();
  if (!data.title.trim() || !data.customer_id) return false;

  if (editingInvoiceId) {
    await window.api.invoices.update(editingInvoiceId, data);
  } else {
    const created = await window.api.invoices.create(data);
    editingInvoiceId = created.id;
  }
  return true;
}

invoiceForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const saved = await saveCurrentInvoice();
  if (!saved) return;

  closeInvoiceDrawer();
  await loadInvoices();
});

invoiceDeleteBtn.addEventListener('click', async () => {
  if (!editingInvoiceId) return;
  const confirmed = confirm('Delete this invoice? This cannot be undone.');
  if (!confirmed) return;

  await window.api.invoices.delete(editingInvoiceId);
  closeInvoiceDrawer();
  await loadInvoices();
});

invoicePaymentLinkBtn.addEventListener('click', async () => {
  if (!editingInvoiceId) return;
  invoicePaymentLinkBtn.disabled = true;
  invoicePaymentLinkBtn.textContent = 'Saving…';
  await saveCurrentInvoice();
  invoicePaymentLinkBtn.textContent = 'Creating…';
  const result = await window.api.payments.createLinkForInvoice(editingInvoiceId);
  invoicePaymentLinkBtn.disabled = false;
  if (result.ok) {
    invoicePaymentLinkDisplay.value = result.invoice.payment_link_url;
    invoicePaymentLinkWrap.hidden = false;
    invoicePaymentLinkBtn.textContent = 'Regenerate payment link';
    await loadInvoices();
  } else {
    invoicePaymentLinkBtn.textContent = 'Create payment link';
    alert(`Couldn't create payment link: ${result.error}`);
  }
});

async function buildInvoiceCopyText() {
  const customer = customers.find((c) => c.id === Number(invoiceForm.elements.customer_id.value));
  const hasPayLink = !invoicePaymentLinkWrap.hidden && invoicePaymentLinkDisplay.value;
  if (!hasPayLink && !confirm("This invoice has no payment link yet, so the page won't have a Pay now button.\n\nPress OK to send it anyway, or Cancel and tap \"Create payment link\" first.")) {
    throw new Error('Cancelled');
  }
  const saved = await saveCurrentInvoice(); // the page shows what's saved, so save first
  if (!saved || !editingInvoiceId) throw new Error('Add a title and choose a customer first.');
  const inv = invoices.find((x) => String(x.id) === String(editingInvoiceId));
  const token = await ensureViewToken('invoices', editingInvoiceId, inv && inv.public_token);
  if (inv) inv.public_token = token;
  const lead = hasPayLink ? "Here's your invoice, with a link to pay online:" : "Here's your invoice:";
  return `Hi ${viewLinkFirstName(customer)}, thank you for choosing EcoHaven Solutions LLC! ${lead}\n${VIEW_PAGE_BASE}?t=${token}`;
}

document.getElementById('btn-copy-invoice-text').addEventListener('click', async () => {
  let text;
  try {
    text = await buildInvoiceCopyText();
  } catch (err) {
    if (err.message !== 'Cancelled') alert(err.message || err);
    return;
  }
  const customerId = invoiceForm.elements.customer_id.value;
  const customer = customers.find((c) => c.id === Number(customerId));
  try {
    await navigator.clipboard.writeText(text);
  } catch (err) {
    // clipboard failed -- the text is still pre-filled in the texting app below
  }
  if (customer && customer.phone) {
    openTextCompose(customer.phone, text);
  } else {
    prompt('No phone number on file. Copy this text manually:', text);
  }
});

invoiceEmailBtn.addEventListener('click', async () => {
  if (!editingInvoiceId) return;
  invoiceEmailBtn.disabled = true;
  invoiceEmailBtn.textContent = 'Saving…';
  await saveCurrentInvoice();
  invoiceEmailBtn.textContent = 'Sending…';
  const result = await window.api.email.sendInvoice(editingInvoiceId);
  invoiceEmailBtn.disabled = false;
  invoiceEmailBtn.textContent = 'Email to customer';
  if (result.ok) {
    alert('Invoice emailed to the customer.');
    await loadInvoices();
  } else {
    alert(`Couldn't send email: ${result.error}`);
  }
});

document.getElementById('btn-new-invoice').addEventListener('click', () => {
  if (customers.length === 0) {
    alert('Add a customer first, then you can create an invoice for them.');
    return;
  }
  openInvoiceDrawer();
});
document.getElementById('btn-close-invoice-drawer').addEventListener('click', closeInvoiceDrawer);
document.getElementById('btn-cancel-invoice-drawer').addEventListener('click', closeInvoiceDrawer);
document.getElementById('btn-add-invoice-line-item').addEventListener('click', () => addInvoiceLineItemRow());
document.getElementById('btn-add-invoice-discount').addEventListener('click', () => {
  addInvoiceLineItemRow({ discount: true, description: 'Discount' });
  const valueInput = invoiceLineItemRowsEl.lastElementChild.querySelector('.li-disc-value');
  if (valueInput) valueInput.focus();
});
document.getElementById('btn-add-job-line-item').addEventListener('click', () => addJobLineItemRow());
document.getElementById('invoice-tax-rate').addEventListener('input', updateInvoiceTotal);
invoiceOverlay.addEventListener('click', closeInvoiceDrawer);
invoiceStatusFilter.addEventListener('change', renderInvoices);

// ===================== Expenses =====================

function receiptUrl(filename) {
  if (!filename) return null;
  if (/^https?:\/\//.test(filename)) return filename; // already a full Supabase Storage URL
  if (window.api.isElectron) return `http://localhost:4000/receipts/${filename}`;
  return `${window.location.origin}/receipts/${filename}`;
}

let expenses = [];
let editingExpenseId = null;
let pendingReceiptData = null; // base64 of a newly-chosen photo, if any
let removeReceiptFlag = false;

const expenseRowsEl = document.getElementById('expense-rows');
const expenseEmptyEl = document.getElementById('expense-empty-state');
const expenseCountEl = document.getElementById('expense-count');

const expenseOverlay = document.getElementById('expense-overlay');
const expenseDrawer = document.getElementById('expense-drawer');
const expenseForm = document.getElementById('expense-form');
const expenseDrawerTitle = document.getElementById('expense-drawer-title');
const expenseDrawerIdTag = document.getElementById('expense-drawer-id-tag');
const expenseDeleteBtn = document.getElementById('btn-delete-expense');
const expenseReceiptInput = document.getElementById('expense-receipt-input');
const expenseReceiptPreviewWrap = document.getElementById('expense-receipt-preview-wrap');
const expenseReceiptPreview = document.getElementById('expense-receipt-preview');

async function loadExpenses() {
  expenses = await window.api.expenses.list();
  renderExpenses();
}

function renderExpenses() {
  expenseCountEl.textContent = `${expenses.length} on file`;
  expenseRowsEl.innerHTML = '';

  if (expenses.length === 0) {
    expenseEmptyEl.hidden = false;
    return;
  }
  expenseEmptyEl.hidden = true;

  for (const exp of expenses) {
    const tr = document.createElement('tr');
    const thumb = exp.receipt_filename
      ? `<img class="receipt-thumb" src="${receiptUrl(exp.receipt_filename)}" />`
      : `<div class="receipt-thumb-placeholder">—</div>`;
    tr.innerHTML = `
      <td>${thumb}</td>
      <td>${exp.expense_date}</td>
      <td class="cell-name">${escapeHtml(exp.vendor)}</td>
      <td>${escapeHtml(exp.category)}</td>
      <td>${formatCurrency(exp.amount)}</td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', () => openExpenseDrawer(exp));
    expenseRowsEl.appendChild(tr);
  }
}

function populateExpenseJobSelect() {
  const select = document.getElementById('expense-job-select');
  const current = select.value;
  select.innerHTML = '<option value="">— None —</option>';
  for (const j of jobs) {
    const opt = document.createElement('option');
    opt.value = j.id;
    opt.textContent = `${j.title} — ${j.customer_name}`;
    select.appendChild(opt);
  }
  select.value = current;
}

function resetReceiptPicker() {
  pendingReceiptData = null;
  removeReceiptFlag = false;
  expenseReceiptInput.value = '';
  expenseReceiptPreviewWrap.hidden = true;
  expenseReceiptPreview.src = '';
}

function openExpenseDrawer(expense = null) {
  editingExpenseId = expense ? expense.id : null;
  expenseForm.reset();
  resetReceiptPicker();
  populateExpenseJobSelect();

  if (expense) {
    expenseDrawerTitle.textContent = 'Edit expense';
    expenseDrawerIdTag.textContent = `X-${String(expense.id).padStart(4, '0')}`;
    expenseDeleteBtn.hidden = false;
    expenseForm.elements.vendor.value = expense.vendor || '';
    expenseForm.elements.amount.value = expense.amount || 0;
    expenseForm.elements.expense_date.value = expense.expense_date || '';
    expenseForm.elements.category.value = expense.category || 'Other';
    expenseForm.elements.job_id.value = expense.job_id || '';
    expenseForm.elements.notes.value = expense.notes || '';
    if (expense.receipt_filename) {
      expenseReceiptPreview.src = receiptUrl(expense.receipt_filename);
      expenseReceiptPreviewWrap.hidden = false;
    }
  } else {
    expenseDrawerTitle.textContent = 'New expense';
    expenseDrawerIdTag.textContent = 'NEW';
    expenseDeleteBtn.hidden = true;
    expenseForm.elements.expense_date.value = dateStr(new Date());
  }

  expenseOverlay.hidden = false;
  expenseDrawer.hidden = false;
}

function closeExpenseDrawer() {
  expenseOverlay.hidden = true;
  expenseDrawer.hidden = true;
  editingExpenseId = null;
}

expenseReceiptInput.addEventListener('change', () => {
  const file = expenseReceiptInput.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    pendingReceiptData = reader.result;
    removeReceiptFlag = false;
    expenseReceiptPreview.src = pendingReceiptData;
    expenseReceiptPreviewWrap.hidden = false;
  };
  reader.readAsDataURL(file);
});

document.getElementById('btn-remove-receipt').addEventListener('click', () => {
  pendingReceiptData = null;
  removeReceiptFlag = true;
  expenseReceiptInput.value = '';
  expenseReceiptPreviewWrap.hidden = true;
  expenseReceiptPreview.src = '';
});

expenseForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(expenseForm).entries());
  if (!data.vendor.trim() || !data.expense_date) return;

  if (pendingReceiptData) data.receipt_data = pendingReceiptData;
  if (removeReceiptFlag) data.remove_receipt = true;

  if (editingExpenseId) {
    await window.api.expenses.update(editingExpenseId, data);
  } else {
    await window.api.expenses.create(data);
  }

  closeExpenseDrawer();
  await loadExpenses();
});

expenseDeleteBtn.addEventListener('click', async () => {
  if (!editingExpenseId) return;
  const confirmed = confirm('Delete this expense? This also removes its receipt photo and cannot be undone.');
  if (!confirmed) return;

  await window.api.expenses.delete(editingExpenseId);
  closeExpenseDrawer();
  await loadExpenses();
});

document.getElementById('btn-new-expense').addEventListener('click', () => openExpenseDrawer());
document.getElementById('btn-close-expense-drawer').addEventListener('click', closeExpenseDrawer);
document.getElementById('btn-cancel-expense-drawer').addEventListener('click', closeExpenseDrawer);
expenseOverlay.addEventListener('click', closeExpenseDrawer);

// ===================== Mileage =====================

let mileageTrips = [];
let editingMileageId = null;
const selectedMileageIds = new Set();

const mileageRowsEl = document.getElementById('mileage-rows');
const mileageEmptyEl = document.getElementById('mileage-empty-state');
const mileageCountEl = document.getElementById('mileage-count');

const mileageOverlay = document.getElementById('mileage-overlay');
const mileageDrawer = document.getElementById('mileage-drawer');
const mileageForm = document.getElementById('mileage-form');
const mileageDrawerTitle = document.getElementById('mileage-drawer-title');
const mileageDrawerIdTag = document.getElementById('mileage-drawer-id-tag');
const mileageDeleteBtn = document.getElementById('btn-delete-mileage');

async function loadMileage() {
  mileageTrips = await window.api.mileage.list();
  renderMileage();
  populateMileageJobSelect();
}

function populateMileageJobSelect() {
  const select = mileageForm.elements.job_id;
  const current = select.value;
  select.innerHTML = '<option value="">— None —</option>';
  for (const j of jobs) {
    const opt = document.createElement('option');
    opt.value = j.id;
    opt.textContent = `${j.title} — ${j.customer_name}`;
    select.appendChild(opt);
  }
  select.value = current;
}

function populateMileageEmployeeSelect() {
  const select = mileageForm.elements.employee_id;
  const current = select.value;
  select.innerHTML = '<option value="">— Unassigned —</option>';
  for (const e of employees.filter((e) => e.active)) {
    const opt = document.createElement('option');
    opt.value = e.id;
    opt.textContent = e.name;
    select.appendChild(opt);
  }
  select.value = current;
}

function renderMileage() {
  mileageCountEl.textContent = `${mileageTrips.length} trips logged`;
  mileageRowsEl.innerHTML = '';

  if (mileageTrips.length === 0) {
    mileageEmptyEl.hidden = false;
    return;
  }
  mileageEmptyEl.hidden = true;

  for (const trip of mileageTrips) {
    const job = trip.job_id ? jobs.find((j) => j.id === trip.job_id) : null;
    const employee = trip.employee_id ? employees.find((e) => e.id === trip.employee_id) : null;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td onclick="event.stopPropagation()"><input type="checkbox" class="mileage-select-checkbox" value="${trip.id}" style="width:auto;" ${selectedMileageIds.has(trip.id) ? 'checked' : ''} /></td>
      <td>${trip.trip_date}</td>
      <td>${trip.miles}</td>
      <td class="cell-name">${escapeHtml(trip.purpose || '—')}</td>
      <td>${employee ? escapeHtml(employee.name) : '—'}</td>
      <td>${job ? escapeHtml(job.title) : '—'}</td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', () => openMileageDrawer(trip));
    tr.querySelector('.mileage-select-checkbox').addEventListener('change', (e) => {
      if (e.target.checked) selectedMileageIds.add(trip.id);
      else selectedMileageIds.delete(trip.id);
      updateDeleteSelectedButton('mileage', selectedMileageIds);
    });
    mileageRowsEl.appendChild(tr);
  }
}

document.getElementById('mileage-select-all').addEventListener('change', (e) => {
  document.querySelectorAll('.mileage-select-checkbox').forEach((cb) => {
    cb.checked = e.target.checked;
    const id = Number(cb.value);
    if (e.target.checked) selectedMileageIds.add(id);
    else selectedMileageIds.delete(id);
  });
  updateDeleteSelectedButton('mileage', selectedMileageIds);
});

document.getElementById('btn-delete-selected-mileage').addEventListener('click', async () => {
  const count = selectedMileageIds.size;
  if (!confirm(`Delete ${count} trip(s)? This can't be undone.`)) return;

  const btn = document.getElementById('btn-delete-selected-mileage');
  btn.disabled = true;
  btn.textContent = 'Deleting…';

  for (const id of selectedMileageIds) {
    await window.api.mileage.delete(id);
  }
  selectedMileageIds.clear();
  btn.disabled = false;

  await loadMileage();
});

function openMileageDrawer(trip = null) {
  editingMileageId = trip ? trip.id : null;
  mileageForm.reset();
  populateMileageJobSelect();
  populateMileageEmployeeSelect();

  if (trip) {
    mileageDrawerTitle.textContent = 'Edit trip';
    mileageDrawerIdTag.textContent = `M-${String(trip.id).padStart(4, '0')}`;
    mileageDeleteBtn.hidden = false;
    mileageForm.elements.trip_date.value = trip.trip_date || '';
    mileageForm.elements.miles.value = trip.miles || 0;
    mileageForm.elements.purpose.value = trip.purpose || '';
    mileageForm.elements.job_id.value = trip.job_id || '';
    mileageForm.elements.employee_id.value = trip.employee_id || '';
  } else {
    mileageDrawerTitle.textContent = 'Log trip';
    mileageDrawerIdTag.textContent = 'NEW';
    mileageDeleteBtn.hidden = true;
    mileageForm.elements.trip_date.value = dateStr(new Date());
  }

  mileageOverlay.hidden = false;
  mileageDrawer.hidden = false;
}

function closeMileageDrawer() {
  mileageOverlay.hidden = true;
  mileageDrawer.hidden = true;
  editingMileageId = null;
}

mileageForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(mileageForm).entries());
  if (!data.trip_date || !data.miles) return;

  if (editingMileageId) {
    await window.api.mileage.update(editingMileageId, data);
  } else {
    await window.api.mileage.create(data);
  }

  closeMileageDrawer();
  await loadMileage();
});

mileageDeleteBtn.addEventListener('click', async () => {
  if (!editingMileageId) return;
  if (!confirm('Delete this trip? This cannot be undone.')) return;

  await window.api.mileage.delete(editingMileageId);
  closeMileageDrawer();
  await loadMileage();
});

document.getElementById('btn-new-mileage').addEventListener('click', () => openMileageDrawer());
document.getElementById('btn-close-mileage-drawer').addEventListener('click', closeMileageDrawer);
document.getElementById('btn-cancel-mileage-drawer').addEventListener('click', closeMileageDrawer);
mileageOverlay.addEventListener('click', closeMileageDrawer);

// ===================== Send Announcement =====================

const selectedAnnouncementCustomerIds = new Set();

function openAnnouncementDrawer() {
  document.getElementById('announcement-form').reset();
  selectedAnnouncementCustomerIds.clear();
  document.getElementById('announcement-search').value = '';
  renderAnnouncementCustomerList();
  document.getElementById('announcement-overlay').hidden = false;
  document.getElementById('announcement-drawer').hidden = false;
}

function closeAnnouncementDrawer() {
  document.getElementById('announcement-overlay').hidden = true;
  document.getElementById('announcement-drawer').hidden = true;
}

function renderAnnouncementCustomerList() {
  const wrap = document.getElementById('announcement-customer-list');
  const query = document.getElementById('announcement-search').value.trim().toLowerCase();

  // Only customers with an email who haven't opted out are even eligible.
  const eligible = customers.filter((c) => c.email && !c.exclude_from_mass_comms);
  const filtered = query ? eligible.filter((c) => c.name.toLowerCase().includes(query)) : eligible;

  if (filtered.length === 0) {
    wrap.innerHTML = '<p class="empty-sub" style="margin:0;">No eligible customers found (need an email on file, and not opted out of mass communications).</p>';
    updateAnnouncementRecipientCount();
    return;
  }

  wrap.innerHTML = filtered
    .map(
      (c) => `
      <label class="batch-customer-row">
        <input type="checkbox" class="announcement-customer-checkbox" value="${c.id}" ${selectedAnnouncementCustomerIds.has(c.id) ? 'checked' : ''} />
        ${escapeHtml(c.name)}
      </label>`
    )
    .join('');

  wrap.querySelectorAll('.announcement-customer-checkbox').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const id = Number(e.target.value);
      if (e.target.checked) selectedAnnouncementCustomerIds.add(id);
      else selectedAnnouncementCustomerIds.delete(id);
      updateAnnouncementRecipientCount();
    });
  });

  updateAnnouncementRecipientCount();
}

function updateAnnouncementRecipientCount() {
  document.getElementById('announcement-recipient-count').textContent = `${selectedAnnouncementCustomerIds.size} recipient(s) selected`;
}

document.getElementById('announcement-search').addEventListener('input', renderAnnouncementCustomerList);

document.getElementById('btn-announcement-select-all').addEventListener('click', () => {
  document.querySelectorAll('.announcement-customer-checkbox').forEach((cb) => {
    cb.checked = true;
    selectedAnnouncementCustomerIds.add(Number(cb.value));
  });
  updateAnnouncementRecipientCount();
});

document.getElementById('btn-announcement-select-none').addEventListener('click', () => {
  document.querySelectorAll('.announcement-customer-checkbox').forEach((cb) => (cb.checked = false));
  selectedAnnouncementCustomerIds.clear();
  updateAnnouncementRecipientCount();
});

document.getElementById('announcement-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target).entries());

  if (selectedAnnouncementCustomerIds.size === 0) {
    alert('Select at least one recipient first.');
    return;
  }
  if (!confirm(`Send this to ${selectedAnnouncementCustomerIds.size} customer(s), BCC'd? This can't be undone.`)) return;

  const btn = document.getElementById('btn-send-announcement-submit');
  btn.disabled = true;
  btn.textContent = 'Sending…';

  const result = await window.api.email.sendAnnouncement(data.subject, data.message, Array.from(selectedAnnouncementCustomerIds));

  btn.disabled = false;
  btn.textContent = 'Send announcement';

  if (result.ok) {
    alert(`Sent to ${result.sentCount} recipient(s).`);
    closeAnnouncementDrawer();
  } else {
    alert(`Couldn't send: ${result.error}`);
  }
});

document.getElementById('btn-send-announcement').addEventListener('click', openAnnouncementDrawer);
document.getElementById('btn-close-announcement-drawer').addEventListener('click', closeAnnouncementDrawer);
document.getElementById('btn-cancel-announcement-drawer').addEventListener('click', closeAnnouncementDrawer);
document.getElementById('announcement-overlay').addEventListener('click', closeAnnouncementDrawer);

// ===================== Review campaign =====================
// REVIEW-CAMPAIGN-PATCH

const selectedReviewCustomerIds = new Set();
const REVIEW_SKIP_DAYS = 180;
const REVIEW_BATCH_SIZE = 15; // customers per server call, so nothing times out

function reviewAskedInfo(c) {
  // Returns text like "asked 3/4/2026" if this customer was already asked, else ''.
  if (c.review_requested_at) {
    const ageDays = (Date.now() - new Date(c.review_requested_at).getTime()) / 86400000;
    if (ageDays < REVIEW_SKIP_DAYS) return 'asked ' + new Date(c.review_requested_at).toLocaleDateString();
  }
  const askedOnJob = jobs.some((j) => j.customer_id === c.id && Number(j.review_requested) === 1);
  return askedOnJob ? 'asked on a job' : '';
}

function reviewEligibleCustomers() {
  const onlyCompleted = document.getElementById('review-only-completed').checked;
  const skipAsked = document.getElementById('review-skip-asked').checked;
  const query = document.getElementById('review-search').value.trim().toLowerCase();
  return customers.filter((c) => {
    if (!c.email || c.exclude_from_mass_comms) return false;
    if (onlyCompleted && !jobs.some((j) => j.customer_id === c.id && j.status === 'completed')) return false;
    if (skipAsked && reviewAskedInfo(c)) return false;
    if (query && !c.name.toLowerCase().includes(query)) return false;
    return true;
  });
}

function updateReviewRecipientCount() {
  document.getElementById('review-recipient-count').textContent = `${selectedReviewCustomerIds.size} recipient(s) selected`;
}

function renderReviewCustomerList() {
  const wrap = document.getElementById('review-customer-list');
  const list = reviewEligibleCustomers();
  // Anyone no longer shown (filters changed) is dropped from the selection.
  const shownIds = new Set(list.map((c) => c.id));
  Array.from(selectedReviewCustomerIds).forEach((id) => { if (!shownIds.has(id)) selectedReviewCustomerIds.delete(id); });

  if (!list.length) {
    wrap.innerHTML = '<p class="empty-sub" style="margin:0;">No matching customers (they need an email on file, not opted out, and match the checkboxes above).</p>';
    updateReviewRecipientCount();
    return;
  }
  wrap.innerHTML = list
    .map((c) => {
      const asked = reviewAskedInfo(c);
      return `
      <label class="batch-customer-row">
        <input type="checkbox" class="review-customer-checkbox" value="${c.id}" ${selectedReviewCustomerIds.has(c.id) ? 'checked' : ''} />
        ${escapeHtml(c.name)}${asked ? ` <span style="color:#A9AC9E;font-size:12px;">(${escapeHtml(asked)})</span>` : ''}
      </label>`;
    })
    .join('');
  wrap.querySelectorAll('.review-customer-checkbox').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const id = Number(e.target.value);
      if (e.target.checked) selectedReviewCustomerIds.add(id);
      else selectedReviewCustomerIds.delete(id);
      updateReviewRecipientCount();
    });
  });
  updateReviewRecipientCount();
}

function openReviewDrawer() {
  document.getElementById('review-form').reset();
  document.getElementById('review-message').value = '';
  document.getElementById('review-search').value = '';
  selectedReviewCustomerIds.clear();
  renderReviewCustomerList();
  document.getElementById('review-overlay').hidden = false;
  document.getElementById('review-drawer').hidden = false;
}

function closeReviewDrawer() {
  document.getElementById('review-overlay').hidden = true;
  document.getElementById('review-drawer').hidden = true;
}

['review-only-completed', 'review-skip-asked'].forEach((id) => document.getElementById(id).addEventListener('change', renderReviewCustomerList));
document.getElementById('review-search').addEventListener('input', renderReviewCustomerList);
document.getElementById('btn-review-select-all').addEventListener('click', () => {
  document.querySelectorAll('.review-customer-checkbox').forEach((cb) => { cb.checked = true; selectedReviewCustomerIds.add(Number(cb.value)); });
  updateReviewRecipientCount();
});
document.getElementById('btn-review-select-none').addEventListener('click', () => {
  document.querySelectorAll('.review-customer-checkbox').forEach((cb) => (cb.checked = false));
  selectedReviewCustomerIds.clear();
  updateReviewRecipientCount();
});

document.getElementById('btn-review-test').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    const result = await window.api.email.sendReviewCampaign([], document.getElementById('review-message').value, true);
    if (result && result.ok) alert('Test sent to your own email. Check your inbox (and spam folder).');
    else alert("Couldn't send the test: " + ((result && result.error) || 'unknown error'));
  } catch (err) { alert('Something went wrong: ' + (err && err.message ? err.message : err)); }
  btn.disabled = false;
  btn.textContent = 'Send a test to myself';
});

document.getElementById('review-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const ids = Array.from(selectedReviewCustomerIds);
  if (!ids.length) { alert('Select at least one customer first.'); return; }
  if (!confirm(`Send a review request to ${ids.length} customer(s)? Each gets their own email. This can't be undone.`)) return;

  const btn = document.getElementById('btn-send-review-submit');
  const message = document.getElementById('review-message').value;
  btn.disabled = true;
  let sent = 0;
  const failed = [];
  let skipped = 0;
  let stopError = '';
  for (let i = 0; i < ids.length; i += REVIEW_BATCH_SIZE) {
    btn.textContent = `Sending ${Math.min(i + REVIEW_BATCH_SIZE, ids.length)}/${ids.length}…`;
    try {
      const result = await window.api.email.sendReviewCampaign(ids.slice(i, i + REVIEW_BATCH_SIZE), message, false);
      if (!result || result.ok === false) { stopError = (result && result.error) || 'unknown error'; break; }
      sent += result.sentCount || 0;
      skipped += result.skipped || 0;
      (result.failed || []).forEach((f) => failed.push(f));
    } catch (err) { stopError = err && err.message ? err.message : String(err); break; }
  }
  btn.disabled = false;
  btn.textContent = 'Send review requests';

  let summary = `Sent ${sent} review request(s).`;
  if (skipped) summary += ` Skipped ${skipped} (no email or opted out).`;
  if (failed.length) summary += `\n\nCouldn't send to: ${failed.map((f) => f.name).join(', ')}.`;
  if (stopError) summary += `\n\nStopped early: ${stopError}`;
  alert(summary);
  if (typeof loadCustomers === 'function') await loadCustomers();
  if (!stopError) closeReviewDrawer(); else renderReviewCustomerList();
});

document.getElementById('btn-review-campaign').addEventListener('click', openReviewDrawer);
document.getElementById('btn-close-review-drawer').addEventListener('click', closeReviewDrawer);
document.getElementById('btn-cancel-review-drawer').addEventListener('click', closeReviewDrawer);
document.getElementById('review-overlay').addEventListener('click', closeReviewDrawer);

// ===================== Leads =====================

let leads = [];
let editingLeadId = null;
const selectedLeadIds = new Set();

const leadRowsEl = document.getElementById('lead-rows');
const leadEmptyEl = document.getElementById('lead-empty-state');
const leadCountEl = document.getElementById('lead-count');
const leadStatusFilter = document.getElementById('lead-status-filter');
const leadRelevanceFilter = document.getElementById('lead-relevance-filter');

const leadOverlay = document.getElementById('lead-overlay');
const leadDrawer = document.getElementById('lead-drawer');
const leadForm = document.getElementById('lead-form');
const leadDrawerTitle = document.getElementById('lead-drawer-title');
const leadDrawerIdTag = document.getElementById('lead-drawer-id-tag');
const leadDeleteBtn = document.getElementById('btn-delete-lead');
const leadConvertBtn = document.getElementById('btn-convert-lead');

async function loadLeads() {
  leads = await window.api.leads.list();
  renderLeads();
  renderLeadSourceReport();
  renderPotentialLeads();
}


document.getElementById('btn-weather-opportunities')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const host = document.getElementById('weather-opportunity-results');
  button.disabled = true;
  host.textContent = 'Checking National Weather Service forecast…';
  try {
    const result = await window.api.leadGenerator({ action: 'weather' });
    host.replaceChildren();
    if (!result.drafts?.length) {
      host.textContent = 'No weather trigger matched the current forecast.';
      return;
    }
    for (const draft of result.drafts) {
      const card = document.createElement('div');
      card.style.cssText = 'border-top:1px solid var(--line, #ddd);padding:10px 0;';
      const heading = document.createElement('strong');
      heading.textContent = `${draft.title} · ${draft.date}`;
      const forecast = document.createElement('p');
      forecast.textContent = draft.forecast;
      const suggestion = document.createElement('p');
      suggestion.textContent = draft.message;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'btn btn-ghost';
      copy.textContent = 'Copy draft idea';
      copy.addEventListener('click', async () => {
        await navigator.clipboard.writeText(draft.message);
        copy.textContent = 'Copied';
      });
      card.append(heading, forecast, suggestion, copy);
      host.appendChild(card);
    }
  } catch (error) {
    host.textContent = error.message || 'Could not check the weather forecast.';
  } finally {
    button.disabled = false;
  }
});

const scanLeadsButton = document.getElementById('btn-scan-leads');
scanLeadsButton.addEventListener('click', async () => {
  const status = document.getElementById('lead-scan-status');
  scanLeadsButton.disabled = true;
  status.textContent = 'Scanning…';
  try {
    const result = await window.api.leadGenerator({ action: 'scan' });
    status.textContent = `${result.added} new leads` +
      (result.unavailable.length ? `. Unavailable: ${result.unavailable.join(', ')}` : '');
    await loadLeads();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    scanLeadsButton.disabled = false;
  }
});

const leadSmsButton = document.getElementById('btn-queue-lead-sms');
const leadEmailButton = document.getElementById('btn-send-lead-email');
async function sendDiscoveredLeadOutreach(channel) {
  const lead = leads.find((item) => item.id === editingLeadId);
  if (!lead?.discovery_key) return;
  const consent = document.getElementById('lead-sms-consent').value.trim();
  const status = document.getElementById('lead-outreach-status');
  const field = channel === 'sms' ? 'phone' : 'email';
  const recipient = lead[field];
  if (!recipient || leadForm.elements[field].value.trim() !== recipient.trim()) {
    status.textContent = 'Save the contact on this lead, then reopen it.';
    return;
  }
  if (channel === 'sms' && !consent) {
    status.textContent = 'Record the recipient’s advance text opt-in first.';
    return;
  }
  if (!confirm(`${channel === 'sms' ? 'Queue a Work text' : 'Send marketing email'} to ${recipient}?`)) return;
  leadSmsButton.disabled = leadEmailButton.disabled = true;
  try {
    const result = await window.api.leadGenerator({ action: 'outreach', id: lead.id, channel, consent });
    status.textContent = result.status;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    leadSmsButton.disabled = leadEmailButton.disabled = false;
  }
}
leadSmsButton.addEventListener('click', () => sendDiscoveredLeadOutreach('sms'));
leadEmailButton.addEventListener('click', () => sendDiscoveredLeadOutreach('email'));

function isPermitLead(lead) {
  return /permit/i.test(String(lead.source || '')) || /^(?:spokanegis|permitstack):/i.test(String(lead.discovery_key || ''));
}

function isLikelyLandscapingPermit(lead) {
  const permitType = String(lead.name || '');
  const details = `${permitType} ${lead.notes || ''}`;
  return /new[ -]?construction|new (build|home|residence|dwelling)|single[- ]family|subdivision|irrigation|sprinkler|landscap|xeriscap|vacant lot|building lot/i.test(details);
}

function isPotentialPermitLead(lead) {
  return isPermitLead(lead) && !String(lead.source || '').startsWith('Qualified from ');
}

function renderLeads() {
  const statusQuery = leadStatusFilter.value;
  const activeLeads = leads.filter((lead) => !isPotentialPermitLead(lead));
  const filtered = statusQuery ? activeLeads.filter((lead) => lead.status === statusQuery) : activeLeads;

  const followUpsDue = leads.filter((lead) => lead.follow_up_date && lead.follow_up_date <= dateStr(new Date()) && !['converted', 'lost'].includes(lead.status)).length;
  leadCountEl.textContent = `${activeLeads.length} on file${followUpsDue ? ` · ${followUpsDue} follow-up${followUpsDue === 1 ? '' : 's'} due` : ''}`;
  leadRowsEl.innerHTML = '';

  if (filtered.length === 0) {
    leadEmptyEl.hidden = false;
    return;
  }
  leadEmptyEl.hidden = true;

  const LEAD_STATUS_LABELS = { new: 'New', contacted: 'Contacted', estimate_scheduled: 'Estimate scheduled', estimate_sent: 'Estimate sent', follow_up: 'Follow-up needed', converted: 'Converted', lost: 'Lost' };

  for (const lead of filtered) {
    const followUp = lead.follow_up_date ? (lead.follow_up_date < dateStr(new Date()) ? `Overdue · ${lead.follow_up_date}` : lead.follow_up_date === dateStr(new Date()) ? 'Due today' : lead.follow_up_date) : '—';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td onclick="event.stopPropagation()"><input type="checkbox" class="lead-select-checkbox" value="${lead.id}" style="width:auto;" ${selectedLeadIds.has(lead.id) ? 'checked' : ''} /></td>
      <td class="cell-name">${escapeHtml(lead.name)}</td>
      <td>${escapeHtml(lead.phone || '—')}</td>
      <td>${escapeHtml(lead.source || '—')}</td>
      <td><span class="badge badge-${lead.status === 'converted' ? 'paid' : lead.status === 'lost' ? 'cancelled' : 'unpaid'}">${LEAD_STATUS_LABELS[lead.status] || lead.status}</span></td>
      <td>${escapeHtml(followUp)}</td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', () => openLeadDrawer(lead));
    tr.querySelector('.lead-select-checkbox').addEventListener('change', (e) => {
      if (e.target.checked) selectedLeadIds.add(lead.id);
      else selectedLeadIds.delete(lead.id);
      updateDeleteSelectedButton('lead', selectedLeadIds);
    });
    leadRowsEl.appendChild(tr);
  }
}


function permitPriority(lead) {
  const details = `${lead.name || ''} ${lead.notes || ''}`;
  if (/irrigation|sprinkler|landscap|xeriscap/i.test(details)) return { score: 100, label: 'Highest' };
  if (/new[ -]?construction|single[- ]family|new (build|home|residence|dwelling)/i.test(details)) return { score: 85, label: 'High' };
  if (/subdivision|vacant lot|building lot|residential|grading|foundation/i.test(details)) return { score: 65, label: 'Good' };
  return { score: 30, label: 'Review' };
}

function renderPotentialLeads() {
  const host = document.getElementById('potential-lead-rows');
  const empty = document.getElementById('potential-lead-empty');
  const filter = document.getElementById('potential-relevance-filter')?.value || 'all';
  const permits = leads.filter(isPotentialPermitLead);
  const filtered = permits
    .filter((lead) => filter === 'likely' ? isLikelyLandscapingPermit(lead) : filter === 'other' ? !isLikelyLandscapingPermit(lead) : true)
    .sort((left, right) => permitPriority(right).score - permitPriority(left).score || String(left.name || '').localeCompare(String(right.name || '')));
  document.getElementById('potential-lead-count').textContent = `${permits.length} permit lead${permits.length === 1 ? '' : 's'} to review · highest priority first`;
  host.innerHTML = '';
  empty.hidden = filtered.length > 0;
  for (const lead of filtered) {
    const priority = permitPriority(lead);
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="cell-name">${escapeHtml(lead.name || 'Permit')}</td><td>${escapeHtml(lead.address || '—')}</td><td><strong>${priority.label}</strong><br>${isLikelyLandscapingPermit(lead) ? 'Likely landscaping match' : 'Review details'}</td><td><button type="button" class="btn btn-primary promote-potential-lead">Promote to Leads</button></td>`;
    tr.addEventListener('click', (event) => { if (!event.target.closest('button')) openLeadDrawer(lead); });
    tr.querySelector('.promote-potential-lead').addEventListener('click', async (event) => {
      event.stopPropagation();
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const originalSource = String(lead.source || 'Permit');
        await window.api.leads.update(lead.id, { source: `Qualified from ${originalSource}` });
        await loadLeads();
      } catch (error) {
        button.disabled = false;
        alert(error.message || 'Could not promote this permit lead.');
      }
    });
    host.appendChild(tr);
  }
}
leadStatusFilter.addEventListener('change', renderLeads);
leadRelevanceFilter?.addEventListener('change', renderLeads);
document.getElementById('potential-relevance-filter')?.addEventListener('change', renderPotentialLeads);

const scanPotentialLeadsButton = document.getElementById('btn-scan-potential-leads');

const showPotentialMapButton = document.getElementById('btn-show-potential-map');
const potentialMapPanel = document.getElementById('potential-map-panel');
document.getElementById('btn-hide-potential-map')?.addEventListener('click', () => {
  potentialMapPanel.hidden = true;
});
showPotentialMapButton?.addEventListener('click', async () => {
  const status = document.getElementById('potential-map-status');
  const image = document.getElementById('potential-map-image');
  potentialMapPanel.hidden = false;
  image.hidden = true;
  if (!mapboxAccessToken) {
    status.textContent = 'Add a Mapbox access token in Settings to display the map.';
    return;
  }
  const prospects = leads.filter((lead) => isPotentialPermitLead(lead) && lead.address).slice(0, 40);
  if (!prospects.length) {
    status.textContent = 'No potential permit leads have an address to map yet.';
    return;
  }
  showPotentialMapButton.disabled = true;
  status.textContent = 'Locating permit addresses…';
  const points = [];
  for (const lead of prospects) {
    const point = await geocodeAddress(lead.address);
    if (point && Number.isFinite(point.lon) && Number.isFinite(point.lat)) points.push(point);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!points.length) {
    status.textContent = 'Could not locate the potential permit addresses.';
    showPotentialMapButton.disabled = false;
    return;
  }
  const overlays = points.map((point) => `pin-s+2c7a3b(${point.lon},${point.lat})`).join(',');
  image.onload = () => {
    image.hidden = false;
    status.textContent = `${points.length} of ${prospects.length} potential permit address(es) mapped.`;
  };
  image.onerror = () => {
    status.textContent = 'Map service did not return an image. The permit list is still available below.';
  };
  image.src = `https://api.mapbox.com/styles/v1/mapbox/streets-v12/static/${overlays}/auto/1024x600?access_token=${encodeURIComponent(mapboxAccessToken)}`;
  showPotentialMapButton.disabled = false;
});
scanPotentialLeadsButton?.addEventListener('click', async () => {
  const status = document.getElementById('potential-lead-status');
  scanPotentialLeadsButton.disabled = true;
  status.textContent = 'Scanning permits…';
  try {
    const result = await window.api.leadGenerator({ action: 'scan' });
    status.textContent = `${result.added} new permit or feed leads` + (result.unavailable?.length ? `. Unavailable: ${result.unavailable.join(', ')}` : '');
    await loadLeads();
  } catch (error) { status.textContent = error.message || 'Permit scan failed.'; }
  finally { scanPotentialLeadsButton.disabled = false; }
});

document.getElementById('lead-select-all').addEventListener('change', (e) => {
  document.querySelectorAll('.lead-select-checkbox').forEach((cb) => {
    cb.checked = e.target.checked;
    const id = Number(cb.value);
    if (e.target.checked) selectedLeadIds.add(id);
    else selectedLeadIds.delete(id);
  });
  updateDeleteSelectedButton('lead', selectedLeadIds);
});

document.getElementById('btn-delete-selected-leads').addEventListener('click', async () => {
  const count = selectedLeadIds.size;
  if (!confirm(`Delete ${count} lead(s)? This can't be undone.`)) return;

  const btn = document.getElementById('btn-delete-selected-leads');
  btn.disabled = true;
  btn.textContent = 'Deleting…';

  for (const id of selectedLeadIds) {
    await window.api.leads.delete(id);
  }
  selectedLeadIds.clear();
  btn.disabled = false;

  await loadLeads();
});

function openLeadDrawer(lead = null) {
  editingLeadId = lead ? lead.id : null;
  leadForm.reset();
  const sourceEmailWrap = document.getElementById('lead-source-email-wrap');
  const sourceEmailLink = document.getElementById('lead-source-email-link');
  const emailLine = String(lead?.notes || '').split(/\r?\n/).find((line) => line.trim().toLowerCase().startsWith('source email:'));
  let sourceEmailUrl = '';
  if (emailLine) {
    try {
      const parsedEmailUrl = new URL(emailLine.slice(emailLine.indexOf(':') + 1).trim());
      const pathParts = parsedEmailUrl.pathname.split('/');
      const threadId = parsedEmailUrl.hash.startsWith('#all/') ? parsedEmailUrl.hash.slice(5) : '';
      if (parsedEmailUrl.protocol === 'https:' && parsedEmailUrl.hostname === 'mail.google.com' &&
          pathParts.length === 5 && pathParts[1] === 'mail' && pathParts[2] === 'u' &&
          /^\\d+$/.test(pathParts[3]) && pathParts[4] === '' && /^[A-Za-z0-9_-]+$/.test(threadId)) {
        sourceEmailUrl = parsedEmailUrl.href;
      }
    } catch (_err) {}
  }
  if (sourceEmailWrap && sourceEmailLink) {
    sourceEmailWrap.hidden = !sourceEmailUrl;
    if (sourceEmailUrl) sourceEmailLink.href = sourceEmailUrl;
  }
  document.getElementById('discovered-lead-outreach').hidden =
    !lead?.discovery_key || ['converted', 'lost'].includes(lead.status);
  const outreachStatus = document.getElementById('lead-outreach-status');
  outreachStatus.textContent = '';
  if (lead?.discovery_key) {
    window.api.leadGenerator({ action: 'status', id: lead.id }).then((result) => {
      if (editingLeadId === lead.id && !outreachStatus.textContent) outreachStatus.textContent = result.status;
    }).catch(() => {});
  }

  if (lead) {
    leadDrawerTitle.textContent = 'Edit lead';
    leadDrawerIdTag.textContent = `#${lead.id}`;
    leadDeleteBtn.hidden = false;
    leadConvertBtn.hidden = lead.status === 'converted';
    leadForm.elements.name.value = lead.name || '';
    leadForm.elements.phone.value = lead.phone || '';
    leadForm.elements.email.value = lead.email || '';
    leadForm.elements.address.value = lead.address || '';
    leadForm.elements.source.value = lead.source || '';
    leadForm.elements.status.value = lead.status || 'new';
    leadForm.elements.follow_up_date.value = lead.follow_up_date || '';
    leadForm.elements.notes.value = lead.notes || '';
  } else {
    leadDrawerTitle.textContent = 'New lead';
    leadDrawerIdTag.textContent = 'NEW';
    leadDeleteBtn.hidden = true;
    leadConvertBtn.hidden = true;
    leadForm.elements.follow_up_date.value = '';
  }

  refreshLeadQuoteInfo(lead ? lead.id : null);
  renderLeadPhotos(lead ? lead.id : null); // LEAD-PHOTOS-PATCH

  leadOverlay.hidden = false;
  leadDrawer.hidden = false;
}

// LEAD-PHOTOS-PATCH: photos the customer attached on the public estimate form.
async function renderLeadPhotos(leadId) {
  const wrap = document.getElementById('lead-photos-wrap');
  const gallery = document.getElementById('lead-photo-gallery');
  if (!wrap || !gallery) return;
  gallery.innerHTML = '';
  wrap.hidden = true;
  if (!leadId) return;
  let rows;
  try {
    rows = await window.api.leadPhotos.list(leadId);
  } catch (err) {
    return; // table not set up yet -- nothing to show
  }
  if (leadId !== editingLeadId || !rows.length) return;
  wrap.hidden = false;
  rows.forEach((photo) => {
    const item = document.createElement('div');
    item.className = 'photo-gallery-item';
    item.innerHTML = `
      <a href="${escapeHtml(photo.file_url)}" target="_blank" rel="noopener"><img src="${escapeHtml(photo.file_url)}" loading="lazy" alt="Customer photo" /></a>
      <button type="button" class="photo-remove" aria-label="Remove photo">&times;</button>
    `;
    item.querySelector('.photo-remove').addEventListener('click', async () => {
      if (!confirm('Remove this photo?')) return;
      try {
        await window.api.leadPhotos.delete(photo.id);
      } catch (err) {
        alert(err.message);
      }
      renderLeadPhotos(leadId);
    });
    gallery.appendChild(item);
  });
}

// Shows a small "linked estimate" readout on the Lead detail screen when
// the public quote form created a real Estimate for this Lead (an item was
// selected on the website, not just a general message). Quietly does
// nothing if there isn't one -- this is a convenience readout, not
// something that should ever block opening a Lead.
async function refreshLeadQuoteInfo(leadId) {
  const infoEl = document.getElementById('lead-quote-info');
  if (!infoEl) return;
  infoEl.hidden = true;
  infoEl.textContent = '';
  if (!leadId) return;
  try {
    const linked = await window.api.leads.getQuotes(leadId);
    if (!linked || !linked.length) return;
    const full = await window.api.quotes.get(linked[0].id);
    const statusLabel = QUOTE_STATUS_LABELS[full.status] || full.status;
    const acceptedNote = full.status === 'approved' ? ' — accepted online ✓' : '';
    infoEl.textContent = `Linked estimate E-${full.number}: ${statusLabel}${acceptedNote} · ${formatCurrency(full.total)}`;
    infoEl.hidden = false;
  } catch (err) {
    // Convenience readout only -- fail silently.
  }
}

function closeLeadDrawer() {
  leadOverlay.hidden = true;
  leadDrawer.hidden = true;
  editingLeadId = null;
}

leadForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(leadForm).entries());
  if (!data.name.trim()) return;

  if (editingLeadId) {
    await window.api.leads.update(editingLeadId, data);
  } else {
    await window.api.leads.create(data);
  }

  closeLeadDrawer();
  await loadLeads();
});

leadDeleteBtn.addEventListener('click', async () => {
  if (!editingLeadId) return;
  if (!confirm('Delete this lead? This cannot be undone.')) return;

  await window.api.leads.delete(editingLeadId);
  closeLeadDrawer();
  await loadLeads();
});

leadConvertBtn.addEventListener('click', async () => {
  if (!editingLeadId) return;
  if (!confirm('Convert this lead to a full customer record?')) return;

  await window.api.leads.convertToCustomer(editingLeadId);
  closeLeadDrawer();
  await loadLeads();
  await loadCustomers();
  alert('Converted! Find them in Customers now.');
});

document.getElementById('btn-new-lead').addEventListener('click', () => openLeadDrawer());
document.getElementById('btn-close-lead-drawer').addEventListener('click', closeLeadDrawer);
document.getElementById('btn-cancel-lead-drawer').addEventListener('click', closeLeadDrawer);
leadOverlay.addEventListener('click', closeLeadDrawer);

// ===================== Employees =====================

let employees = [];
let editingEmployeeId = null;
const selectedEmployeeIds = new Set();

const employeeRowsEl = document.getElementById('employee-rows');
const employeeEmptyEl = document.getElementById('employee-empty-state');
const employeeCountEl = document.getElementById('employee-count');

const employeeOverlay = document.getElementById('employee-overlay');
const employeeDrawer = document.getElementById('employee-drawer');
const employeeForm = document.getElementById('employee-form');
const employeeDrawerTitle = document.getElementById('employee-drawer-title');
const employeeDrawerIdTag = document.getElementById('employee-drawer-id-tag');
const employeeDeleteBtn = document.getElementById('btn-delete-employee');

async function loadEmployees() {
  employees = await window.api.employees.list();
  renderEmployees();
  populateTimeclockEmployeeSelect();
}

function renderEmployees() {
  employeeCountEl.textContent = `${employees.length} on file`;
  employeeRowsEl.innerHTML = '';

  if (employees.length === 0) {
    employeeEmptyEl.hidden = false;
    return;
  }
  employeeEmptyEl.hidden = true;

  for (const emp of employees) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td onclick="event.stopPropagation()"><input type="checkbox" class="employee-select-checkbox" value="${emp.id}" style="width:auto;" ${selectedEmployeeIds.has(emp.id) ? 'checked' : ''} /></td>
      <td class="cell-name">${escapeHtml(emp.name)}</td>
      <td>${escapeHtml(emp.phone || '—')}</td>
      <td>${escapeHtml(emp.email || '—')}</td>
      <td><span class="badge badge-${emp.active ? 'paid' : 'unpaid'}">${emp.active ? 'Active' : 'Inactive'}</span></td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', () => openEmployeeDrawer(emp));
    tr.querySelector('.employee-select-checkbox').addEventListener('change', (e) => {
      if (e.target.checked) selectedEmployeeIds.add(emp.id);
      else selectedEmployeeIds.delete(emp.id);
      updateDeleteSelectedButton('employee', selectedEmployeeIds);
    });
    employeeRowsEl.appendChild(tr);
  }
}

document.getElementById('employee-select-all').addEventListener('change', (e) => {
  document.querySelectorAll('.employee-select-checkbox').forEach((cb) => {
    cb.checked = e.target.checked;
    const id = Number(cb.value);
    if (e.target.checked) selectedEmployeeIds.add(id);
    else selectedEmployeeIds.delete(id);
  });
  updateDeleteSelectedButton('employee', selectedEmployeeIds);
});

document.getElementById('btn-delete-selected-employees').addEventListener('click', async () => {
  const count = selectedEmployeeIds.size;
  if (!confirm(`Delete ${count} employee(s)? This also deletes their time entries. This can't be undone.`)) return;

  const btn = document.getElementById('btn-delete-selected-employees');
  btn.disabled = true;
  btn.textContent = 'Deleting…';

  for (const id of selectedEmployeeIds) {
    await window.api.employees.delete(id);
  }
  selectedEmployeeIds.clear();
  btn.disabled = false;

  await loadEmployees();
});

function openEmployeeDrawer(emp = null) {
  editingEmployeeId = emp ? emp.id : null;
  employeeForm.reset();

  if (emp) {
    employeeDrawerTitle.textContent = 'Edit employee';
    employeeDrawerIdTag.textContent = `#${emp.id}`;
    employeeDeleteBtn.hidden = false;
    employeeForm.elements.name.value = emp.name || '';
    employeeForm.elements.phone.value = emp.phone || '';
    employeeForm.elements.email.value = emp.email || '';
    employeeForm.elements.active.checked = !!emp.active;
  } else {
    employeeDrawerTitle.textContent = 'New employee';
    employeeDrawerIdTag.textContent = 'NEW';
    employeeDeleteBtn.hidden = true;
  }

  employeeOverlay.hidden = false;
  employeeDrawer.hidden = false;
}

function closeEmployeeDrawer() {
  employeeOverlay.hidden = true;
  employeeDrawer.hidden = true;
  editingEmployeeId = null;
}

employeeForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(employeeForm).entries());
  if (!data.name.trim()) return;

  if (editingEmployeeId) {
    await window.api.employees.update(editingEmployeeId, data);
  } else {
    await window.api.employees.create(data);
  }

  closeEmployeeDrawer();
  await loadEmployees();
});

employeeDeleteBtn.addEventListener('click', async () => {
  if (!editingEmployeeId) return;
  if (!confirm('Delete this employee? This also deletes their time entries and cannot be undone.')) return;

  await window.api.employees.delete(editingEmployeeId);
  closeEmployeeDrawer();
  await loadEmployees();
});

document.getElementById('btn-new-employee').addEventListener('click', () => openEmployeeDrawer());
document.getElementById('btn-close-employee-drawer').addEventListener('click', closeEmployeeDrawer);
document.getElementById('btn-cancel-employee-drawer').addEventListener('click', closeEmployeeDrawer);
employeeOverlay.addEventListener('click', closeEmployeeDrawer);

// ===================== Time Clock =====================

let currentTimeEntry = null; // today's entry for whoever is selected in the picker

function populateTimeclockEmployeeSelect() {
  const select = document.getElementById('timeclock-employee-select');
  const current = select.value || localStorage.getItem('timeclock_employee_id') || '';
  select.innerHTML = employees
    .filter((e) => e.active)
    .map((e) => `<option value="${e.id}">${escapeHtml(e.name)}</option>`)
    .join('');
  if (current) select.value = current;
  refreshTimeclockStatus();
}

document.getElementById('timeclock-employee-select').addEventListener('change', (e) => {
  localStorage.setItem('timeclock_employee_id', e.target.value);
  refreshTimeclockStatus();
});

async function refreshTimeclockStatus() {
  const select = document.getElementById('timeclock-employee-select');
  const employeeId = Number(select.value);
  const statusEl = document.getElementById('timeclock-status');
  const inBtn = document.getElementById('btn-clock-in');
  const startLunchBtn = document.getElementById('btn-start-lunch');
  const endLunchBtn = document.getElementById('btn-end-lunch');
  const outBtn = document.getElementById('btn-clock-out');

  if (!employeeId) {
    statusEl.textContent = 'Add an employee first.';
    [inBtn, startLunchBtn, endLunchBtn, outBtn].forEach((b) => (b.hidden = true));
    return;
  }

  const today = dateStr(new Date());
  currentTimeEntry = await window.api.timeEntries.getToday(employeeId, today);

  const fmt = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : null);

  if (!currentTimeEntry) {
    statusEl.textContent = "Not clocked in yet today.";
    inBtn.hidden = false;
    startLunchBtn.hidden = true;
    endLunchBtn.hidden = true;
    outBtn.hidden = true;
  } else if (!currentTimeEntry.clock_out) {
    const parts = [`Clocked in at ${fmt(currentTimeEntry.clock_in)}`];
    if (currentTimeEntry.lunch_start && !currentTimeEntry.lunch_end) parts.push(`on lunch since ${fmt(currentTimeEntry.lunch_start)}`);
    else if (currentTimeEntry.lunch_end) parts.push(`lunch ${fmt(currentTimeEntry.lunch_start)}–${fmt(currentTimeEntry.lunch_end)}`);
    statusEl.textContent = parts.join(', ');

    inBtn.hidden = true;
    const onLunch = currentTimeEntry.lunch_start && !currentTimeEntry.lunch_end;
    startLunchBtn.hidden = !!currentTimeEntry.lunch_start;
    endLunchBtn.hidden = !onLunch;
    outBtn.hidden = false;
  } else {
    statusEl.textContent = `Done for today — clocked out at ${fmt(currentTimeEntry.clock_out)}.`;
    [inBtn, startLunchBtn, endLunchBtn, outBtn].forEach((b) => (b.hidden = true));
  }
}

document.getElementById('btn-clock-in').addEventListener('click', async () => {
  const employeeId = Number(document.getElementById('timeclock-employee-select').value);
  if (!employeeId) return;
  await window.api.timeEntries.clockIn(employeeId, dateStr(new Date()));
  await refreshTimeclockStatus();
  await loadTimesheet();
});

document.getElementById('btn-start-lunch').addEventListener('click', async () => {
  if (!currentTimeEntry) return;
  await window.api.timeEntries.startLunch(currentTimeEntry.id);
  await refreshTimeclockStatus();
  await loadTimesheet();
});

document.getElementById('btn-end-lunch').addEventListener('click', async () => {
  if (!currentTimeEntry) return;
  await window.api.timeEntries.endLunch(currentTimeEntry.id);
  await refreshTimeclockStatus();
  await loadTimesheet();
});

document.getElementById('btn-clock-out').addEventListener('click', async () => {
  if (!currentTimeEntry) return;
  await window.api.timeEntries.clockOut(currentTimeEntry.id);
  await refreshTimeclockStatus();
  await loadTimesheet();
});

async function loadTimesheet() {
  const entries = await window.api.timeEntries.list();
  const rowsEl = document.getElementById('timesheet-rows');
  const emptyEl = document.getElementById('timesheet-empty-state');
  rowsEl.innerHTML = '';

  if (entries.length === 0) {
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;

  const fmt = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '—');

  for (const entry of entries.slice(0, 100)) {
    let hours = '—';
    if (entry.clock_in && entry.clock_out) {
      let ms = new Date(entry.clock_out) - new Date(entry.clock_in);
      if (entry.lunch_start && entry.lunch_end) ms -= new Date(entry.lunch_end) - new Date(entry.lunch_start);
      hours = (ms / 3600000).toFixed(2);
    }
    const lunch = entry.lunch_start ? `${fmt(entry.lunch_start)}–${fmt(entry.lunch_end)}` : '—';

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${entry.work_date}</td>
      <td>${escapeHtml(entry.employee_name)}</td>
      <td>${fmt(entry.clock_in)}</td>
      <td>${lunch}</td>
      <td>${fmt(entry.clock_out)}</td>
      <td>${hours}</td>
    `;
    rowsEl.appendChild(tr);
  }
}

// ===================== Settings =====================

const settingsForm = document.getElementById('settings-form');
let defaultTaxRate = 0;
let mileageRate = 0.70;
let twilioEnabled = false;

async function loadSettings() {
  const settings = await window.api.settings.get();
  if (settings.default_tax_rate) {
    settingsForm.elements.default_tax_rate.value = settings.default_tax_rate;
    defaultTaxRate = parseFloat(settings.default_tax_rate) || 0;
  }
  if (settings.mileage_rate) {
    settingsForm.elements.mileage_rate.value = settings.mileage_rate;
    mileageRate = parseFloat(settings.mileage_rate) || 0;
  }
  twilioEnabled = settings.twilio_enabled === '1' || settings.twilio_enabled === 'on';
  settingsForm.elements.twilio_enabled.checked = twilioEnabled;
  if (settings.google_review_url) {
    reviewSettingsForm.elements.google_review_url.value = settings.google_review_url;
  }
  if (settings.facebook_review_url) {
    reviewSettingsForm.elements.facebook_review_url.value = settings.facebook_review_url;
  }
  if (settings.mapbox_access_token) {
    mapboxSettingsForm.elements.mapbox_access_token.value = settings.mapbox_access_token;
    mapboxAccessToken = settings.mapbox_access_token;
  }
}

settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(settingsForm).entries());
  await window.api.settings.set('default_tax_rate', data.default_tax_rate || '0');
  await window.api.settings.set('mileage_rate', data.mileage_rate || '0.70');
  await window.api.settings.set('twilio_enabled', data.twilio_enabled ? '1' : '0');
  twilioEnabled = !!data.twilio_enabled;
  defaultTaxRate = parseFloat(data.default_tax_rate) || 0;
  mileageRate = parseFloat(data.mileage_rate) || 0.70;
  alert('Settings saved.');
});

const reviewSettingsForm = document.getElementById('review-settings-form');
reviewSettingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(reviewSettingsForm).entries());
  await window.api.settings.set('google_review_url', data.google_review_url || '');
  await window.api.settings.set('facebook_review_url', data.facebook_review_url || '');
  alert('Review links saved.');
});

const mapboxSettingsForm = document.getElementById('mapbox-settings-form');
mapboxSettingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(mapboxSettingsForm).entries());
  await window.api.settings.set('mapbox_access_token', data.mapbox_access_token || '');
  mapboxAccessToken = data.mapbox_access_token || '';
  alert('Mapbox settings saved.');
});

const leadSourceSettingsForm = document.getElementById('lead-source-settings-form');
leadSourceSettingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const status = document.getElementById('lead-source-settings-status');
  const fields = Object.fromEntries(new FormData(leadSourceSettingsForm).entries());
  const button = leadSourceSettingsForm.querySelector('button[type="submit"]');
  button.disabled = true;
  status.textContent = 'Saving securely…';
  try {
    const result = await window.api.leadGenerator({ action: 'configure', permitstack_api_key: fields.permitstack_api_key, lead_feed_url: fields.lead_feed_url });
    status.textContent = `${result.configured.join(' and ') || 'No lead sources'} configured in Supabase Vault.`;
    leadSourceSettingsForm.elements.permitstack_api_key.value = '';
    leadSourceSettingsForm.elements.lead_feed_url.value = '';
  } catch (error) { status.textContent = error.message; }
  finally { button.disabled = false; }
});

// ===================== Saved Line Items =====================

let lineItemTemplates = [];
let serviceCategories = [];

async function loadTemplates() {
  lineItemTemplates = await window.api.lineItemTemplates.list();
  serviceCategories = await window.api.serviceCategories.list();
  renderLineItemTemplateList();
  renderCategoryList();
  populateCategorySelect();
}

function renderCategoryList() {
  const wrap = document.getElementById('category-list');
  if (serviceCategories.length === 0) {
    wrap.innerHTML = '<p class="empty-sub" style="margin:0;">No categories yet.</p>';
    return;
  }
  wrap.innerHTML = serviceCategories
    .map(
      (c) => `
      <div class="unscheduled-job-row" style="margin-bottom:6px;" data-edit-cat="${c.id}">
        <div style="display:flex; align-items:center; gap:10px;">
          ${c.image_url ? `<img src="${escapeHtml(c.image_url)}" style="width:36px; height:36px; object-fit:cover; border-radius:6px;" />` : ''}
          <div class="ujr-title">${escapeHtml(c.name)}</div>
        </div>
        <button type="button" class="btn btn-ghost btn-small" data-delete-cat="${c.id}" onclick="event.stopPropagation()">Delete</button>
      </div>`
    )
    .join('');
  wrap.querySelectorAll('[data-delete-cat]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this category?')) return;
      await window.api.serviceCategories.delete(Number(btn.dataset.deleteCat));
      if (editingCategoryId === Number(btn.dataset.deleteCat)) cancelCategoryEdit();
      await loadTemplates();
    });
  });
  wrap.querySelectorAll('[data-edit-cat]').forEach((row) => {
    row.style.cursor = 'pointer';
    row.addEventListener('click', () => {
      const cat = serviceCategories.find((c) => c.id === Number(row.dataset.editCat));
      if (cat) startCategoryEdit(cat);
    });
  });
}

function populateCategorySelect() {
  const select = document.getElementById('lit-category');
  const current = select.value;
  select.innerHTML = '<option value="">— None —</option>' + serviceCategories.map((c) => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join('');
  select.value = current;
}

let editingCategoryId = null;

function startCategoryEdit(cat) {
  editingCategoryId = cat.id;
  document.getElementById('cat-name').value = cat.name;
  document.getElementById('cat-image-url').value = cat.image_url || '';
  document.getElementById('btn-submit-category').textContent = 'Update category';
  document.getElementById('btn-cancel-category-edit').style.display = 'inline-block';
  document.getElementById('cat-name').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function cancelCategoryEdit() {
  editingCategoryId = null;
  document.getElementById('category-form').reset();
  document.getElementById('btn-submit-category').textContent = '+ Add category';
  document.getElementById('btn-cancel-category-edit').style.display = 'none';
}

document.getElementById('btn-cancel-category-edit').addEventListener('click', cancelCategoryEdit);

document.getElementById('category-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('cat-name').value.trim();
  const image_url = document.getElementById('cat-image-url').value.trim();
  if (!name) return;
  if (editingCategoryId) {
    await window.api.serviceCategories.update(editingCategoryId, { name, image_url });
  } else {
    await window.api.serviceCategories.create({ name, image_url });
  }
  cancelCategoryEdit();
  await loadTemplates();
});

function formatPriceOrRange(t) {
  if (t.unit_price_max && t.unit_price_max > t.unit_price) {
    return `${formatCurrency(t.unit_price)}–${formatCurrency(t.unit_price_max)}`;
  }
  return formatCurrency(t.unit_price);
}

function formatBudgetPriceOrRange(t) {
  if (!t.budget_price) return null;
  if (t.budget_price_max && t.budget_price_max > t.budget_price) {
    return `${formatCurrency(t.budget_price)}–${formatCurrency(t.budget_price_max)}`;
  }
  return formatCurrency(t.budget_price);
}

function renderLineItemTemplateList() {
  const wrap = document.getElementById('line-item-template-list');
  if (lineItemTemplates.length === 0) {
    wrap.innerHTML = '<p class="empty-sub" style="margin:0;">No saved items yet.</p>';
    return;
  }
  wrap.innerHTML = lineItemTemplates
    .map(
      (t) => `
      <div class="unscheduled-job-row" style="margin-bottom:6px;" data-edit-lit="${t.id}">
        <div>
          <div class="ujr-title">${escapeHtml(t.description)}${t.allow_quantity ? '' : ' <span style="font-weight:400; opacity:0.7;">(qty locked to 1)</span>'}${t.category ? ` <span style="font-weight:400; opacity:0.7;">[${escapeHtml(t.category)}]</span>` : ''}</div>
          <div class="ujr-customer">${t.has_tier_pricing ? 'Premium: ' : ''}${formatPriceOrRange(t)}${t.has_tier_pricing && formatBudgetPriceOrRange(t) ? ' · Budget: ' + formatBudgetPriceOrRange(t) : ''}${t.notes ? ' — ' + escapeHtml(t.notes) : ''}</div>
        </div>
        <button type="button" class="btn btn-ghost btn-small" data-delete-lit="${t.id}" onclick="event.stopPropagation()">Delete</button>
      </div>`
    )
    .join('');
  wrap.querySelectorAll('[data-delete-lit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this saved item?')) return;
      await window.api.lineItemTemplates.delete(Number(btn.dataset.deleteLit));
      if (editingLineItemTemplateId === Number(btn.dataset.deleteLit)) cancelLineItemTemplateEdit();
      await loadTemplates();
    });
  });
  wrap.querySelectorAll('[data-edit-lit]').forEach((row) => {
    row.style.cursor = 'pointer';
    row.addEventListener('click', () => {
      const t = lineItemTemplates.find((x) => x.id === Number(row.dataset.editLit));
      if (t) startLineItemTemplateEdit(t);
    });
  });
}

let editingLineItemTemplateId = null;

function startLineItemTemplateEdit(t) {
  editingLineItemTemplateId = t.id;
  document.getElementById('lit-description').value = t.description;
  document.getElementById('lit-price').value = t.unit_price;
  document.getElementById('lit-price-max').value = t.unit_price_max || '';
  document.getElementById('lit-has-tier-pricing').checked = !!t.has_tier_pricing;
  document.getElementById('lit-premium-price-label').style.display = t.has_tier_pricing ? 'block' : 'none';
  document.getElementById('lit-budget-fields').style.display = t.has_tier_pricing ? 'block' : 'none';
  document.getElementById('lit-budget-price').value = t.budget_price || '';
  document.getElementById('lit-budget-price-max').value = t.budget_price_max || '';
  document.getElementById('lit-budget-notes').value = t.budget_notes || '';
  document.getElementById('lit-has-size-pricing').checked = !!t.has_size_pricing;
  document.getElementById('lit-size-fields').style.display = t.has_size_pricing ? 'block' : 'none';
  document.getElementById('lit-size-budget-fields').style.display = (t.has_size_pricing && t.has_tier_pricing) ? 'block' : 'none';
  document.getElementById('lit-small-price').value = t.small_price || '';
  document.getElementById('lit-small-price-max').value = t.small_price_max || '';
  document.getElementById('lit-large-price').value = t.large_price || '';
  document.getElementById('lit-large-price-max').value = t.large_price_max || '';
  document.getElementById('lit-small-budget-price').value = t.small_budget_price || '';
  document.getElementById('lit-small-budget-price-max').value = t.small_budget_price_max || '';
  document.getElementById('lit-large-budget-price').value = t.large_budget_price || '';
  document.getElementById('lit-large-budget-price-max').value = t.large_budget_price_max || '';
  document.getElementById('lit-notes').value = t.notes || '';
  document.getElementById('lit-allow-quantity').checked = !!t.allow_quantity;
  document.getElementById('lit-category').value = t.category || '';
  document.getElementById('btn-submit-lit').textContent = 'Update saved item';
  document.getElementById('btn-cancel-lit-edit').style.display = 'inline-block';
  document.getElementById('lit-description').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function cancelLineItemTemplateEdit() {
  editingLineItemTemplateId = null;
  document.getElementById('line-item-template-form').reset();
  document.getElementById('lit-premium-price-label').style.display = 'none';
  document.getElementById('lit-budget-fields').style.display = 'none';
  document.getElementById('lit-size-fields').style.display = 'none';
  document.getElementById('lit-size-budget-fields').style.display = 'none';
  document.getElementById('btn-submit-lit').textContent = '+ Add saved item';
  document.getElementById('btn-cancel-lit-edit').style.display = 'none';
}

document.getElementById('btn-cancel-lit-edit').addEventListener('click', cancelLineItemTemplateEdit);

document.getElementById('lit-has-tier-pricing').addEventListener('change', function () {
  document.getElementById('lit-premium-price-label').style.display = this.checked ? 'block' : 'none';
  document.getElementById('lit-budget-fields').style.display = this.checked ? 'block' : 'none';
  document.getElementById('lit-size-budget-fields').style.display = (this.checked && document.getElementById('lit-has-size-pricing').checked) ? 'block' : 'none';
});

document.getElementById('lit-has-size-pricing').addEventListener('change', function () {
  document.getElementById('lit-size-fields').style.display = this.checked ? 'block' : 'none';
  document.getElementById('lit-size-budget-fields').style.display = (this.checked && document.getElementById('lit-has-tier-pricing').checked) ? 'block' : 'none';
});

document.getElementById('line-item-template-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const description = document.getElementById('lit-description').value.trim();
  const unit_price = document.getElementById('lit-price').value;
  const unit_price_max = document.getElementById('lit-price-max').value;
  const has_tier_pricing = document.getElementById('lit-has-tier-pricing').checked;
  const budget_price = document.getElementById('lit-budget-price').value;
  const budget_price_max = document.getElementById('lit-budget-price-max').value;
  const budget_notes = document.getElementById('lit-budget-notes').value.trim();
  const has_size_pricing = document.getElementById('lit-has-size-pricing').checked;
  const small_price = document.getElementById('lit-small-price').value;
  const small_price_max = document.getElementById('lit-small-price-max').value;
  const large_price = document.getElementById('lit-large-price').value;
  const large_price_max = document.getElementById('lit-large-price-max').value;
  const small_budget_price = document.getElementById('lit-small-budget-price').value;
  const small_budget_price_max = document.getElementById('lit-small-budget-price-max').value;
  const large_budget_price = document.getElementById('lit-large-budget-price').value;
  const large_budget_price_max = document.getElementById('lit-large-budget-price-max').value;
  const notes = document.getElementById('lit-notes').value.trim();
  const allow_quantity = document.getElementById('lit-allow-quantity').checked;
  const category = document.getElementById('lit-category').value;
  if (!description) return;
  const payload = { description, unit_price, unit_price_max, has_tier_pricing, budget_price, budget_price_max, budget_notes, has_size_pricing, small_price, small_price_max, large_price, large_price_max, small_budget_price, small_budget_price_max, large_budget_price, large_budget_price_max, notes, allow_quantity, category };
  if (editingLineItemTemplateId) {
    await window.api.lineItemTemplates.update(editingLineItemTemplateId, payload);
  } else {
    await window.api.lineItemTemplates.create(payload);
  }
  cancelLineItemTemplateEdit();
  await loadTemplates();
});

// ---- Quick Add picker (shared by Estimates and Invoices) ----
let quickAddTarget = null; // 'quote' or 'invoice'

function openQuickAddPicker(target) {
  quickAddTarget = target;
  const listEl = document.getElementById('quick-add-list');
  const emptyEl = document.getElementById('quick-add-empty');

  if (lineItemTemplates.length === 0) {
    listEl.innerHTML = '';
    emptyEl.hidden = false;
  } else {
    emptyEl.hidden = true;
    listEl.innerHTML = lineItemTemplates
      .map(
        (t, i) => `
        <div class="unscheduled-job-row" data-index="${i}">
          <div>
            <div class="ujr-title">${escapeHtml(t.description)}</div>
            <div class="ujr-customer">${formatPriceOrRange(t)}</div>
          </div>
          <span>›</span>
        </div>`
      )
      .join('');
    listEl.querySelectorAll('[data-index]').forEach((row) => {
      row.addEventListener('click', () => {
        const t = lineItemTemplates[Number(row.dataset.index)];
        const item = { description: t.description, quantity: 1, unit_price: t.unit_price, notes: t.notes || '' };
        if (quickAddTarget === 'quote') {
          addLineItemRow(item);
          updateQuoteTotal();
        } else if (quickAddTarget === 'job') {
          addJobLineItemRow(item);
          updateJobTotal();
        } else {
          addInvoiceLineItemRow(item);
          updateInvoiceTotal();
        }
        closeQuickAddPicker();
      });
    });
  }

  document.getElementById('quick-add-overlay').hidden = false;
  document.getElementById('quick-add-drawer').hidden = false;
}

function closeQuickAddPicker() {
  document.getElementById('quick-add-overlay').hidden = true;
  document.getElementById('quick-add-drawer').hidden = true;
}

document.getElementById('btn-quick-add-quote-item').addEventListener('click', () => openQuickAddPicker('quote'));
document.getElementById('btn-quick-add-invoice-item').addEventListener('click', () => openQuickAddPicker('invoice'));
document.getElementById('btn-quick-add-job-item').addEventListener('click', () => openQuickAddPicker('job'));
document.getElementById('btn-close-quick-add').addEventListener('click', closeQuickAddPicker);
document.getElementById('quick-add-overlay').addEventListener('click', closeQuickAddPicker);

document.getElementById('btn-download-backup').addEventListener('click', async () => {
  const btn = document.getElementById('btn-download-backup');
  btn.disabled = true;
  btn.textContent = 'Preparing backup…';

  try {
    const backup = {
      exported_at: new Date().toISOString(),
      customers: await window.api.customers.list(),
      jobs: await window.api.jobs.list(),
      quotes: await Promise.all((await window.api.quotes.list()).map((q) => window.api.quotes.get(q.id))),
      invoices: await Promise.all((await window.api.invoices.list()).map((i) => window.api.invoices.get(i.id))),
      expenses: await window.api.expenses.list(),
      settings: await window.api.settings.get(),
    };

    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateTag = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `ecohaven-backup-${dateTag}.json`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    alert(`Backup failed: ${err.message}`);
  }

  btn.disabled = false;
  btn.textContent = 'Download full backup';
});

// ===================== Reports =====================

const reportYearSelect = document.getElementById('report-year-select');
const reportRowsEl = document.getElementById('report-rows');
const reportEmptyEl = document.getElementById('report-empty-state');
const reportExpenseRowsEl = document.getElementById('report-expense-rows');
const reportExpenseEmptyEl = document.getElementById('report-expense-empty-state');
let currentReportRows = [];
let currentReportExpenses = [];
let currentReportMileage = [];

async function loadReportYears() {
  const years = await window.api.reports.getAvailableYears();
  reportYearSelect.innerHTML = years.map((y) => `<option value="${y}">${y}</option>`).join('');
  if (years.length) await loadReportForYear(years[0]);
}

async function loadReportForYear(year) {
  currentReportRows = await window.api.reports.getYearlyInvoiceReport(year);
  currentReportExpenses = await window.api.expenses.listByYear(year);
  currentReportMileage = await window.api.mileage.listByYear(year);
  renderReport();
  renderLeadSourceReport();
  loadReferralReport().catch(() => {});
}

async function loadReferralReport() {
  const host = document.getElementById('referral-report');
  if (!host || !window.api.referrals) return;
  const referrals = await window.api.referrals.list();
  if (!referrals.length) {
    host.innerHTML = '<p class="empty-sub">No code-based referrals yet. Share a customer referral code from the customer drawer.</p>';
    return;
  }
  const table = document.createElement('table');
  table.className = 'ticket-table';
  table.innerHTML = '<thead><tr><th>Referrer</th><th>Referred prospect</th><th>Credit</th><th>Status</th><th></th></tr></thead>';
  const tbody = document.createElement('tbody');
  for (const referral of referrals) {
    const referrer = customers.find((customer) => customer.id === referral.referrer_customer_id);
    const referredCustomer = customers.find((customer) => customer.id === referral.referred_customer_id);
    const referredLead = leads.find((lead) => lead.id === referral.referred_lead_id);
    const row = document.createElement('tr');
    for (const value of [
      referrer?.name || 'Customer',
      referredCustomer?.name || referredLead?.name || 'Website prospect',
      formatCurrency(Number(referral.reward_amount_cents || 0) / 100),
      referral.status,
    ]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.appendChild(cell);
    }
    const actionCell = document.createElement('td');
    if (referral.status === 'pending' || referral.status === 'earned') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-ghost';
      button.textContent = referral.status === 'pending' ? 'Mark earned' : 'Mark redeemed';
      button.addEventListener('click', async () => {
        if (referral.status === 'pending' && !confirm('Confirm the referred customer completed a paid job before earning this credit?')) return;
        if (referral.status === 'earned' && !confirm('Confirm the service credit has been applied before marking it redeemed?')) return;
        const nextStatus = referral.status === 'pending' ? 'earned' : 'redeemed';
        const updates = nextStatus === 'earned'
          ? { status: nextStatus, earned_at: new Date().toISOString() }
          : { status: nextStatus, redeemed_at: new Date().toISOString() };
        try {
          button.disabled = true;
          await window.api.referrals.update(referral.id, updates);
          await loadReferralReport();
        } catch (error) {
          button.disabled = false;
          alert(error.message || 'Could not update the referral credit.');
        }
      });
      actionCell.appendChild(button);
    }
    row.appendChild(actionCell);
    tbody.appendChild(row);
  }
  table.appendChild(tbody);
  const wrapper = document.createElement('div');
  wrapper.className = 'table-wrap';
  wrapper.appendChild(table);
  host.replaceChildren(wrapper);
}

function renderLeadSourceReport() {
  const host = document.getElementById('lead-source-report');
  if (!host) return;
  const sources = new Map();
  for (const lead of leads) {
    const source = String(lead.source || 'Unspecified').trim() || 'Unspecified';
    const row = sources.get(source) || { total: 0, active: 0, converted: 0, revenue: 0 };
    row.total += 1;
    if (lead.status === 'converted') {
      row.converted += 1;
      const customer = customers.find((item) => item.id === lead.converted_customer_id) || customers.find((item) => (item.phone && item.phone === lead.phone) || (item.email && item.email === lead.email));
      if (customer) row.revenue += currentReportRows.filter((invoice) => invoice.customer_id === customer.id && invoice.status === 'paid').reduce((sum, invoice) => sum + Number(invoice.total || 0), 0);
    } else if (lead.status !== 'lost') row.active += 1;
    sources.set(source, row);
  }
  const rows = [...sources.entries()].sort((a, b) => b[1].revenue - a[1].revenue || b[1].converted - a[1].converted || a[0].localeCompare(b[0]));
  host.innerHTML = rows.length ? `<div class="table-wrap"><table class="ticket-table"><thead><tr><th>Lead source</th><th>Leads</th><th>Active</th><th>Converted</th><th>Paid revenue</th></tr></thead><tbody>${rows.map(([source, x]) => `<tr><td>${escapeHtml(source)}</td><td>${x.total}</td><td>${x.active}</td><td>${x.converted}</td><td>${formatCurrency(x.revenue)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty-sub">Add leads and record where they came from to see results here.</p>';
}

function renderReport() {
  const rows = currentReportRows;
  let invoiced = 0;
  let collected = 0;
  let outstanding = 0;
  let taxCollected = 0;

  // Quarter buckets, keyed by which quarter the invoice's date falls in.
  const quarters = [
    { label: 'Q1 (Jan–Mar)', invoiced: 0, collected: 0, expenses: 0 },
    { label: 'Q2 (Apr–Jun)', invoiced: 0, collected: 0, expenses: 0 },
    { label: 'Q3 (Jul–Sep)', invoiced: 0, collected: 0, expenses: 0 },
    { label: 'Q4 (Oct–Dec)', invoiced: 0, collected: 0, expenses: 0 },
  ];
  function quarterOf(dateStr) {
    const month = parseInt((dateStr || '').slice(5, 7), 10);
    return Math.min(3, Math.floor((month - 1) / 3));
  }

  reportRowsEl.innerHTML = '';

  if (rows.length === 0) {
    reportEmptyEl.hidden = false;
  } else {
    reportEmptyEl.hidden = true;
    for (const inv of rows) {
      const tax = inv.total - inv.subtotal;
      const dateForQuarter = inv.due_date || inv.created_at.slice(0, 10);
      const q = quarters[quarterOf(dateForQuarter)];

      invoiced += inv.total;
      q.invoiced += inv.total;
      if (inv.status === 'paid') {
        collected += inv.total;
        taxCollected += tax;
        q.collected += inv.total;
      } else {
        outstanding += inv.total;
      }

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="cell-id">I-${inv.number}</td>
        <td>${dateForQuarter}</td>
        <td>${escapeHtml(inv.customer_name)}</td>
        <td>${formatCurrency(inv.subtotal)}</td>
        <td>${formatCurrency(tax)}</td>
        <td>${formatCurrency(inv.total)}</td>
        <td><span class="badge badge-${inv.status}">${INVOICE_STATUS_LABELS[inv.status] || inv.status}</span></td>
      `;
      reportRowsEl.appendChild(tr);
    }
  }

  document.getElementById('report-total-invoiced').textContent = formatCurrency(invoiced);
  document.getElementById('report-total-collected').textContent = formatCurrency(collected);
  document.getElementById('report-total-outstanding').textContent = formatCurrency(outstanding);
  document.getElementById('report-total-tax').textContent = formatCurrency(taxCollected);

  // ---- Expenses: total, category breakdown, and 1099 tracking ----
  let totalExpenses = 0;
  const categoryTotals = {};
  const contractorTotals = {};
  reportExpenseRowsEl.innerHTML = '';
  if (currentReportExpenses.length === 0) {
    reportExpenseEmptyEl.hidden = false;
  } else {
    reportExpenseEmptyEl.hidden = true;
    for (const exp of currentReportExpenses) {
      totalExpenses += exp.amount;
      categoryTotals[exp.category] = (categoryTotals[exp.category] || 0) + exp.amount;
      const q = quarters[quarterOf(exp.expense_date)];
      q.expenses += exp.amount;

      if (exp.category === 'Subcontractors') {
        contractorTotals[exp.vendor] = (contractorTotals[exp.vendor] || 0) + exp.amount;
      }

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${exp.expense_date}</td>
        <td>${escapeHtml(exp.vendor)}</td>
        <td>${escapeHtml(exp.category)}</td>
        <td>${formatCurrency(exp.amount)}</td>
      `;
      reportExpenseRowsEl.appendChild(tr);
    }
  }

  document.getElementById('report-total-expenses').textContent = formatCurrency(totalExpenses);

  // ---- Mileage: log + deduction total ----
  const totalMiles = currentReportMileage.reduce((s, t) => s + t.miles, 0);
  const mileageDeduction = totalMiles * mileageRate;
  document.getElementById('report-mileage-deduction').textContent = formatCurrency(mileageDeduction);
  document.getElementById('report-net-income').textContent = formatCurrency(collected - totalExpenses - mileageDeduction);

  const mileageRowsEl = document.getElementById('report-mileage-rows');
  const mileageEmptyEl = document.getElementById('report-mileage-empty-state');
  mileageRowsEl.innerHTML = '';
  if (currentReportMileage.length === 0) {
    mileageEmptyEl.hidden = false;
  } else {
    mileageEmptyEl.hidden = true;
    for (const trip of currentReportMileage) {
      const employee = trip.employee_id ? employees.find((e) => e.id === trip.employee_id) : null;
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${trip.trip_date}</td>
        <td>${trip.miles}</td>
        <td>${escapeHtml(trip.purpose || '—')}</td>
        <td>${employee ? escapeHtml(employee.name) : '—'}</td>
        <td>${formatCurrency(trip.miles * mileageRate)}</td>
      `;
      mileageRowsEl.appendChild(tr);
    }
  }

  // ---- Quarterly summary table ----
  const quarterlyRowsEl = document.getElementById('report-quarterly-rows');
  quarterlyRowsEl.innerHTML = quarters
    .map(
      (q) => `<tr>
        <td>${q.label}</td>
        <td>${formatCurrency(q.invoiced)}</td>
        <td>${formatCurrency(q.collected)}</td>
        <td>${formatCurrency(q.expenses)}</td>
      </tr>`
    )
    .join('');

  // ---- Expenses by category table ----
  const categoryRowsEl = document.getElementById('report-category-rows');
  const sortedCategories = Object.entries(categoryTotals).sort((a, b) => b[1] - a[1]);
  categoryRowsEl.innerHTML = sortedCategories
    .map(([category, total]) => `<tr><td>${escapeHtml(category)}</td><td>${formatCurrency(total)}</td></tr>`)
    .join('');

  // ---- 1099 tracking table (subcontractors paid, flagging the $600 threshold) ----
  const table1099RowsEl = document.getElementById('report-1099-rows');
  const empty1099El = document.getElementById('report-1099-empty-state');
  const contractorEntries = Object.entries(contractorTotals).sort((a, b) => b[1] - a[1]);
  if (contractorEntries.length === 0) {
    empty1099El.hidden = false;
    table1099RowsEl.innerHTML = '';
  } else {
    empty1099El.hidden = true;
    table1099RowsEl.innerHTML = contractorEntries
      .map(
        ([vendor, total]) => `<tr>
          <td>${escapeHtml(vendor)}</td>
          <td>${formatCurrency(total)}</td>
          <td>${total >= 600 ? '<span class="badge badge-unpaid">Yes — file 1099</span>' : 'No (under $600)'}</td>
        </tr>`
      )
      .join('');
  }
}

reportYearSelect.addEventListener('change', () => loadReportForYear(reportYearSelect.value));

document.getElementById('btn-export-expenses-csv').addEventListener('click', () => {
  if (currentReportExpenses.length === 0) {
    alert('No expenses to export for this year.');
    return;
  }
  const header = ['Date', 'Vendor', 'Category', 'Amount', 'Notes'];
  const lines = currentReportExpenses.map((exp) => [
    exp.expense_date,
    exp.vendor.replace(/,/g, ' '),
    exp.category.replace(/,/g, ' '),
    exp.amount.toFixed(2),
    (exp.notes || '').replace(/,/g, ' ').replace(/\n/g, ' '),
  ]);
  const csv = [header, ...lines].map((row) => row.join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ecohaven-expenses-${reportYearSelect.value}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});

document.getElementById('btn-export-report-csv').addEventListener('click', () => {
  const year = reportYearSelect.value;
  const lines = [];

  lines.push(`EcoHaven Solutions LLC — Tax Summary for ${year}`);
  lines.push('');

  lines.push('=== INCOME (Invoices) ===');
  lines.push(['Invoice', 'Date', 'Customer', 'Subtotal', 'Tax', 'Total', 'Status'].join(','));
  for (const inv of currentReportRows) {
    lines.push(
      [
        `I-${inv.number}`,
        inv.due_date || inv.created_at.slice(0, 10),
        inv.customer_name.replace(/,/g, ' '),
        inv.subtotal.toFixed(2),
        (inv.total - inv.subtotal).toFixed(2),
        inv.total.toFixed(2),
        inv.status,
      ].join(',')
    );
  }
  lines.push('');

  lines.push('=== EXPENSES ===');
  lines.push(['Date', 'Vendor', 'Category', 'Amount', 'Notes'].join(','));
  for (const exp of currentReportExpenses) {
    lines.push(
      [
        exp.expense_date,
        exp.vendor.replace(/,/g, ' '),
        exp.category.replace(/,/g, ' '),
        exp.amount.toFixed(2),
        (exp.notes || '').replace(/,/g, ' ').replace(/\n/g, ' '),
      ].join(',')
    );
  }
  lines.push('');

  lines.push('=== MILEAGE LOG ===');
  lines.push(['Date', 'Miles', 'Purpose', 'Employee', `Deduction (@ $${mileageRate}/mi)`].join(','));
  for (const trip of currentReportMileage) {
    const employee = trip.employee_id ? employees.find((e) => e.id === trip.employee_id) : null;
    lines.push([trip.trip_date, trip.miles, (trip.purpose || '').replace(/,/g, ' '), employee ? employee.name.replace(/,/g, ' ') : '', (trip.miles * mileageRate).toFixed(2)].join(','));
  }
  lines.push('');

  const totalExpenses = currentReportExpenses.reduce((s, e) => s + e.amount, 0);
  const totalMiles = currentReportMileage.reduce((s, t) => s + t.miles, 0);
  const mileageDeduction = totalMiles * mileageRate;
  const collected = currentReportRows.filter((i) => i.status === 'paid').reduce((s, i) => s + i.total, 0);

  lines.push('=== SUMMARY ===');
  lines.push(`Total invoiced,${currentReportRows.reduce((s, i) => s + i.total, 0).toFixed(2)}`);
  lines.push(`Total collected,${collected.toFixed(2)}`);
  lines.push(`Total expenses,${totalExpenses.toFixed(2)}`);
  lines.push(`Total mileage deduction,${mileageDeduction.toFixed(2)}`);
  lines.push(`Net income,${(collected - totalExpenses - mileageDeduction).toFixed(2)}`);

  const csv = lines.join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ecohaven-tax-summary-${year}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});

// ===================== Route map =====================

let routeMap = null;
let routeMarkersLayer = null;
let routeLineLayer = null;
const geocodeCache = {};

window.initRouteMap = function initRouteMap() {
  if (routeMap) {
    setTimeout(() => routeMap.invalidateSize(), 50);
    return;
  }
  routeMap = L.map('route-map').setView([46.6, -119.9], 11); // roughly central WA; recenters once stops load
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
  }).addTo(routeMap);
  routeMarkersLayer = L.layerGroup().addTo(routeMap);

  const dateInput = document.getElementById('route-date-input');
  const today = dateStr(new Date());
  const nextDateWithJobs = findNextDateWithJobs(today);
  dateInput.value = nextDateWithJobs || today;
  loadRoute(dateInput.value);
};

// Finds the earliest scheduled date on or after startDate that has at
// least one non-cancelled job -- so the route map opens showing something
// useful instead of an empty day by default.
function findNextDateWithJobs(startDate) {
  const upcoming = jobs
    .filter((j) => j.scheduled_date && j.scheduled_date >= startDate && j.status !== 'cancelled')
    .map((j) => j.scheduled_date)
    .sort();
  return upcoming[0] || null;
}

async function geocodeAddress(query) {
  if (!query) return null;
  if (geocodeCache[query]) return geocodeCache[query];

  try {
    const url = mapboxAccessToken
      ? `https://api.mapbox.com/search/geocode/v6/forward?q=${encodeURIComponent(query)}&access_token=${mapboxAccessToken}&country=us&limit=1`
      : `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(query)}`;
    const res = await fetch(url);
    const data = await res.json();

    let point = null;
    if (mapboxAccessToken && data.features && data.features[0]) {
      const [lon, lat] = data.features[0].geometry.coordinates;
      point = { lat, lon };
    } else if (!mapboxAccessToken && data && data[0]) {
      point = { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon) };
    }

    if (point) {
      geocodeCache[query] = point;
      return point;
    }
  } catch (err) {
    // network hiccup -- treat as un-geocodable, skip this stop
  }
  return null;
}

async function loadRoute(dateForRoute) {
  const statusEl = document.getElementById('route-status-text');
  const listEl = document.getElementById('route-list');
  listEl.innerHTML = '';
  routeMarkersLayer.clearLayers();
  if (routeLineLayer) {
    routeMap.removeLayer(routeLineLayer);
    routeLineLayer = null;
  }

  const dayJobs = jobs
    .filter((j) => j.scheduled_date === dateForRoute && j.status !== 'cancelled')
    .sort((a, b) => (a.scheduled_time || '').localeCompare(b.scheduled_time || ''));

  if (dayJobs.length === 0) {
    statusEl.textContent = 'No jobs scheduled that day.';
    return;
  }

  statusEl.textContent = `Looking up ${dayJobs.length} address(es)...`;

  const stops = [];
  const failedNames = [];
  for (const job of dayJobs) {
    const customer = customers.find((c) => c.id === job.customer_id);
    if (!customer) continue;

    // Try the full address first, then fall back to looser combinations --
    // a typo'd street number shouldn't mean the stop vanishes entirely.
    const attempts = [
      [customer.address, customer.city, customer.state, customer.zip],
      [customer.city, customer.state, customer.zip],
      [customer.city, customer.state],
    ].map((parts) => parts.filter(Boolean).join(', ')).filter(Boolean);

    if (attempts.length === 0) {
      failedNames.push(`${customer.name} (no address on file)`);
      continue;
    }

    let point = null;
    for (const attempt of attempts) {
      point = await geocodeAddress(attempt);
      await new Promise((resolve) => setTimeout(resolve, 350)); // be polite to the free service
      if (point) break;
    }

    if (point) {
      stops.push({ job, customer, point });
    } else {
      failedNames.push(customer.name);
    }
  }

  if (stops.length === 0) {
    statusEl.textContent = `Could not find map locations for: ${failedNames.join(', ')}. Double-check their addresses in Customers.`;
    return;
  }

  const dayNote = dateForRoute !== dateStr(new Date()) ? `No jobs today — showing ${dateForRoute}. ` : '';

  statusEl.textContent =
    dayNote +
    (failedNames.length > 0
      ? `${stops.length} of ${dayJobs.length} stop(s) mapped. Couldn't locate: ${failedNames.join(', ')}.`
      : `${stops.length} of ${dayJobs.length} stop(s) mapped, in visit order.`);

  const latLngs = stops.map((s) => [s.point.lat, s.point.lon]);

  stops.forEach((stop, index) => {
    const marker = L.marker([stop.point.lat, stop.point.lon]).addTo(routeMarkersLayer);
    marker.bindPopup(`<b>${index + 1}. ${escapeHtml(stop.job.title)}</b><br>${escapeHtml(stop.customer.name)}`);

    const row = document.createElement('div');
    row.className = 'route-stop';
    row.innerHTML = `
      <span class="route-stop-number">${index + 1}</span>
      <div class="route-stop-details">
        <div class="route-stop-title">${escapeHtml(stop.job.title)} — ${escapeHtml(stop.customer.name)}</div>
        <div class="route-stop-sub">${formatTimeRange(stop.job.scheduled_time, stop.job.scheduled_time_end) || 'No time set'} · ${escapeHtml(stop.customer.address || '')}</div>
      </div>
    `;
    row.addEventListener('click', () => {
      routeMap.setView([stop.point.lat, stop.point.lon], 15);
      marker.openPopup();
    });
    listEl.appendChild(row);
  });

  routeLineLayer = L.polyline(latLngs, { color: '#6E7A50', weight: 3, dashArray: '6 6' }).addTo(routeMap);
  routeMap.fitBounds(L.latLngBounds(latLngs), { padding: [30, 30] });
}

document.getElementById('btn-load-route').addEventListener('click', () => {
  const dateInput = document.getElementById('route-date-input');
  loadRoute(dateInput.value || dateStr(new Date()));
});

document.getElementById('btn-load-nearby-leads').addEventListener('click', async () => {
  const status = document.getElementById('nearby-leads-status');
  const list = document.getElementById('nearby-leads-list');
  const button = document.getElementById('btn-load-nearby-leads');
  const date = document.getElementById('route-date-input').value;
  const routeJobs = jobs.filter((j) => j.scheduled_date === date && j.status !== 'cancelled');
  const prospects = leads.filter((l) => !['converted', 'lost'].includes(l.status) && l.address);
  list.innerHTML = '';
  if (!routeJobs.length) { status.textContent = 'Choose a day with scheduled jobs first.'; return; }
  if (!prospects.length) { status.textContent = 'No active leads with addresses are on file.'; return; }
  button.disabled = true; status.textContent = 'Checking lead locations near the route…';
  try {
    const routePoints = [];
    for (const job of routeJobs) {
      const customer = customers.find((c) => c.id === job.customer_id);
      if (!customer) continue;
      const point = await geocodeAddress([customer.address, customer.city, customer.state, customer.zip].filter(Boolean).join(', '));
      if (point) routePoints.push(point);
    }
    if (!routePoints.length) { status.textContent = 'Could not locate the scheduled jobs. Check customer addresses.'; return; }
    const nearby = [];
    for (const lead of prospects) {
      const point = await geocodeAddress(lead.address);
      if (point) {
        const rad = (x) => x * Math.PI / 180;
        const distance = Math.min(...routePoints.map((p) => {
          const dLat = rad(point.lat - p.lat); const dLon = rad(point.lon - p.lon);
          const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(p.lat)) * Math.cos(rad(point.lat)) * Math.sin(dLon / 2) ** 2;
          return 3958.8 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
        }));
        if (distance <= 2) nearby.push({ lead, distance });
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    nearby.sort((a, b) => a.distance - b.distance);
    status.textContent = nearby.length ? `${nearby.length} active lead(s) within 2 miles of the route.` : 'No active leads found within 2 miles of the route.';
    for (const { lead, distance } of nearby) {
      const row = document.createElement('button'); row.type = 'button'; row.className = 'route-stop';
      row.innerHTML = `<strong>${escapeHtml(lead.name)}</strong><span>${escapeHtml(lead.address)} · ${distance.toFixed(1)} mi · ${escapeHtml(lead.source || 'Lead')}</span>`;
      row.addEventListener('click', () => openLeadDrawer(lead)); list.appendChild(row);
    }
  } catch (error) { status.textContent = error.message || 'Could not search nearby leads.'; }
  finally { button.disabled = false; }
});

// ===================== Reminders =====================

async function loadReminders() {
  renderBackflowReminders();
  renderDueForServiceReminders();
}

function renderBackflowReminders() {
  const rowsEl = document.getElementById('backflow-rows');
  const emptyEl = document.getElementById('backflow-empty-state');
  const today = dateStr(new Date());
  const cutoff = dateStr(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000));

  const due = customers
    .filter((c) => c.backflow_due_date && c.backflow_due_date <= cutoff)
    .sort((a, b) => a.backflow_due_date.localeCompare(b.backflow_due_date));

  rowsEl.innerHTML = '';
  if (due.length === 0) {
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;

  for (const c of due) {
    const overdue = c.backflow_due_date < today;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="cell-name">${escapeHtml(c.name)}</td>
      <td>${c.backflow_due_date}</td>
      <td><span class="badge badge-${overdue ? 'unpaid' : 'paid'}">${overdue ? 'Overdue' : 'Due soon'}</span></td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', () => {
      document.querySelector('.nav-item[data-view="customers"]').click();
      setTimeout(() => openCustomerDrawer(c), 50);
    });
    rowsEl.appendChild(tr);
  }
}

function renderDueForServiceReminders() {
  const rowsEl = document.getElementById('due-service-rows');
  const emptyEl = document.getElementById('due-service-empty-state');
  const months = Number(document.getElementById('service-window-select').value);
  document.getElementById('service-window-label').textContent = `${months} months`;

  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - months);
  const cutoffStr = dateStr(cutoff);

  // Most recent completed/scheduled job per customer.
  const lastJobByCustomer = {};
  for (const job of jobs) {
    if (!job.scheduled_date) continue;
    const existing = lastJobByCustomer[job.customer_id];
    if (!existing || job.scheduled_date > existing) lastJobByCustomer[job.customer_id] = job.scheduled_date;
  }

  const overdue = customers
    .filter((c) => {
      const last = lastJobByCustomer[c.id];
      return !last || last < cutoffStr;
    })
    .sort((a, b) => (lastJobByCustomer[a.id] || '').localeCompare(lastJobByCustomer[b.id] || ''));

  rowsEl.innerHTML = '';
  if (overdue.length === 0) {
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;

  for (const c of overdue) {
    const last = lastJobByCustomer[c.id];
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="cell-name">${escapeHtml(c.name)}</td>
      <td>${last || 'Never'}</td>
      <td class="cell-arrow">›</td>
    `;
    tr.addEventListener('click', () => {
      document.querySelector('.nav-item[data-view="customers"]').click();
      setTimeout(() => openCustomerDrawer(c), 50);
    });
    rowsEl.appendChild(tr);
  }
}

document.getElementById('service-window-select').addEventListener('change', renderDueForServiceReminders);

// ===================== Signature capture =====================

let signatureJobId = null;
let sigCanvas, sigCtx, sigDrawing = false;

function renderJobSignaturePreview(job) {
  const wrap = document.getElementById('job-signature-preview-wrap');
  if (job.signature_url) {
    document.getElementById('job-signature-preview').src = job.signature_url;
    document.getElementById('job-signature-meta').textContent = job.signed_at
      ? `Signed ${new Date(job.signed_at).toLocaleDateString()}`
      : '';
    wrap.hidden = false;
  } else {
    wrap.hidden = true;
  }
}

function setupSignatureCanvas() {
  sigCanvas = document.getElementById('signature-canvas');
  const rect = sigCanvas.getBoundingClientRect();
  sigCanvas.width = rect.width * 2;
  sigCanvas.height = rect.height * 2;
  sigCtx = sigCanvas.getContext('2d');
  sigCtx.scale(2, 2);
  sigCtx.lineWidth = 2;
  sigCtx.lineCap = 'round';
  sigCtx.strokeStyle = '#23261F';
  sigCtx.fillStyle = '#fff';
  sigCtx.fillRect(0, 0, rect.width, rect.height);

  function pos(e) {
    const r = sigCanvas.getBoundingClientRect();
    const point = e.touches ? e.touches[0] : e;
    return { x: point.clientX - r.left, y: point.clientY - r.top };
  }
  function start(e) {
    e.preventDefault();
    sigDrawing = true;
    const p = pos(e);
    sigCtx.beginPath();
    sigCtx.moveTo(p.x, p.y);
  }
  function move(e) {
    if (!sigDrawing) return;
    e.preventDefault();
    const p = pos(e);
    sigCtx.lineTo(p.x, p.y);
    sigCtx.stroke();
  }
  function end() {
    sigDrawing = false;
  }

  sigCanvas.onmousedown = start;
  sigCanvas.onmousemove = move;
  sigCanvas.onmouseup = end;
  sigCanvas.onmouseleave = end;
  sigCanvas.ontouchstart = start;
  sigCanvas.ontouchmove = move;
  sigCanvas.ontouchend = end;
}

document.getElementById('btn-capture-signature').addEventListener('click', () => {
  if (!editingJobId) {
    alert('Save the job first, then capture a signature.');
    return;
  }
  signatureJobId = editingJobId;
  document.getElementById('signature-overlay').hidden = false;
  document.getElementById('signature-drawer').hidden = false;
  setTimeout(setupSignatureCanvas, 50); // let the drawer finish rendering first
});

function closeSignatureDrawer() {
  document.getElementById('signature-overlay').hidden = true;
  document.getElementById('signature-drawer').hidden = true;
}

document.getElementById('btn-close-signature-drawer').addEventListener('click', closeSignatureDrawer);
document.getElementById('btn-cancel-signature').addEventListener('click', closeSignatureDrawer);
document.getElementById('signature-overlay').addEventListener('click', closeSignatureDrawer);

document.getElementById('btn-clear-signature').addEventListener('click', () => {
  const rect = sigCanvas.getBoundingClientRect();
  sigCtx.fillStyle = '#fff';
  sigCtx.fillRect(0, 0, rect.width, rect.height);
});

document.getElementById('btn-save-signature').addEventListener('click', async () => {
  const btn = document.getElementById('btn-save-signature');
  btn.disabled = true;
  btn.textContent = 'Saving…';

  const dataUrl = sigCanvas.toDataURL('image/png');
  const updatedJob = await window.api.jobs.saveSignature(signatureJobId, dataUrl);

  btn.disabled = false;
  btn.textContent = 'Save signature';
  closeSignatureDrawer();
  renderJobSignaturePreview(updatedJob);
  await loadJobs();
});

// ===================== Saved cards / automatic payments =====================
// AUTOPAY-PATCH

let currentInvoiceForAutoCharge = null;

function cardOnFileText(c) {
  if (!c || !c.stripe_payment_method_id) return '';
  const brand = c.card_brand ? c.card_brand.charAt(0).toUpperCase() + c.card_brand.slice(1) : 'Card';
  return brand + ' ending ' + (c.card_last4 || '????');
}

function renderCustomerCardStatus(customer) {
  const statusEl = document.getElementById('customer-card-status');
  const emailBtn = document.getElementById('btn-email-card-link');
  const copyBtn = document.getElementById('btn-copy-card-link');
  const removeBtn = document.getElementById('btn-remove-card');
  if (!statusEl) return;
  if (!customer || !customer.id) {
    statusEl.textContent = 'Save the customer first, then you can send a card setup link.';
    emailBtn.hidden = true; copyBtn.hidden = true; removeBtn.hidden = true;
    return;
  }
  const has = !!customer.stripe_payment_method_id;
  statusEl.textContent = has
    ? 'Card on file: ' + cardOnFileText(customer) + (customer.autopay_authorized_at ? ' (saved ' + new Date(customer.autopay_authorized_at).toLocaleDateString() + ')' : '')
    : 'No card saved. Send the customer a link to save one (the link works for 24 hours).';
  emailBtn.hidden = !customer.email;
  emailBtn.textContent = has ? 'Email link to replace card' : 'Email card setup link';
  copyBtn.hidden = false;
  removeBtn.hidden = !has;
}

function currentCardCustomer() {
  return customers.find((c) => String(c.id) === String(editingCustomerId)) || null;
}

async function refreshCustomersAndCardStatus() {
  await loadCustomers();
  renderCustomerCardStatus(currentCardCustomer());
}

document.getElementById('btn-email-card-link').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  if (!editingCustomerId) return;
  btn.disabled = true;
  try {
    const result = await window.api.autopay.cardSetupLink(editingCustomerId, true);
    if (!result || result.ok === false) alert('Could not send: ' + ((result && result.error) || 'unknown error'));
    else alert('Card setup link emailed. You will get an email when they save their card.');
  } catch (err) { alert('Something went wrong: ' + (err && err.message ? err.message : err)); }
  btn.disabled = false;
});

document.getElementById('btn-copy-card-link').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  if (!editingCustomerId) return;
  btn.disabled = true;
  try {
    const result = await window.api.autopay.cardSetupLink(editingCustomerId, false);
    if (!result || result.ok === false || !result.url) {
      alert('Could not create the link: ' + ((result && result.error) || 'unknown error'));
    } else {
      try { await navigator.clipboard.writeText(result.url); alert('Link copied. Paste it into a text message (it works for 24 hours).'); }
      catch (clipErr) { prompt('Copy this link:', result.url); }
    }
  } catch (err) { alert('Something went wrong: ' + (err && err.message ? err.message : err)); }
  btn.disabled = false;
});

document.getElementById('btn-remove-card').addEventListener('click', async () => {
  if (!editingCustomerId) return;
  if (!confirm('Remove the saved card from this customer? Automatic charges will stop for them.')) return;
  try {
    await window.api.autopay.removeCard(editingCustomerId);
    await refreshCustomersAndCardStatus();
  } catch (err) { alert('Something went wrong: ' + (err && err.message ? err.message : err)); }
});

function refreshInvoiceAutoChargeHint() {
  const hint = document.getElementById('invoice-auto-charge-hint');
  if (!hint) return;
  const cust = customers.find((c) => String(c.id) === String(invoiceForm.elements.customer_id.value));
  const parts = [];
  if (cust && cust.stripe_payment_method_id) parts.push('Card on file: ' + cardOnFileText(cust) + '.');
  else if (cust) parts.push('This customer has no saved card yet. Open the customer and send a card setup link.');
  parts.push('You approve each charge first in Reminders; the customer is emailed the invoice and charged a few days later.');
  const inv = currentInvoiceForAutoCharge;
  if (inv && inv.charge_on) parts.push('Charge scheduled for ' + inv.charge_on + '.');
  if (inv && inv.charge_error) parts.push('Note: ' + inv.charge_error);
  if (inv && inv.stripe_note) parts.push('Stripe: ' + inv.stripe_note);
  hint.textContent = parts.join(' ');
}
invoiceForm.elements.customer_id.addEventListener('change', refreshInvoiceAutoChargeHint);

// ===================== Email Outbox (approval queue) =====================
// OUTBOX-PATCH: automatic emails are parked in email_outbox; nothing goes to a
// customer until you press Send here.

const OUTBOX_KIND_LABELS = {
  followup1: 'Estimate follow-up (14 days)',
  followup2: 'Final estimate follow-up (28 days)',
  'job-reminder': 'Job reminder (tomorrow)',
  'web-estimate': 'Website estimate confirmation',
  autocharge: 'Automatic card charge (needs your OK)',
  'plan-sprinkler': 'Full Season Sprinkler Plan reminder',
  'plan-exterior': 'Full Exterior Maintenance Plan reminder',
  'backflow-reminder': 'Backflow test reminder',
};

let outboxPending = [];

function outboxQuoteFor(row) {
  if (!row.quote_id || typeof quotes === 'undefined') return null;
  return quotes.find((q) => String(q.id) === String(row.quote_id)) || null;
}

function updateOutboxBadge() {
  const badge = document.getElementById('outbox-badge');
  if (!badge) return;
  badge.textContent = String(outboxPending.length);
  badge.hidden = outboxPending.length === 0;
}

async function loadOutbox() {
  const msg = document.getElementById('outbox-message');
  if (!msg) return;
  try {
    outboxPending = await window.api.outbox.listPending();
    msg.hidden = true;
  } catch (err) {
    outboxPending = [];
    msg.hidden = false;
    msg.textContent = 'The Outbox is not set up yet. Run add_email_outbox.sql in Supabase (SQL Editor) one time, then tap Refresh. (' + (err && err.message ? err.message : err) + ')';
  }
  updateOutboxBadge();
  renderOutbox();
  try {
    const recent = await window.api.outbox.listRecent();
    renderOutboxHistory(recent);
  } catch (err) { /* history is optional */ }
}

function renderOutbox() {
  const list = document.getElementById('outbox-list');
  const empty = document.getElementById('outbox-empty');
  const msg = document.getElementById('outbox-message');
  if (!list) return;
  list.innerHTML = '';
  empty.hidden = outboxPending.length > 0 || !msg.hidden;
  outboxPending.forEach((row) => {
    const q = outboxQuoteFor(row);
    const stale = q && (q.status === 'approved' || q.status === 'declined');
    const card = document.createElement('div');
    card.className = 'outbox-card' + (stale ? ' is-stale' : '');
    card.dataset.id = row.id;
    const when = row.created_at ? new Date(row.created_at).toLocaleDateString() : '';
    card.innerHTML =
      `<div class="outbox-kind">${escapeHtml(OUTBOX_KIND_LABELS[row.kind] || row.kind)}</div>` +
      `<div class="outbox-subject">${escapeHtml(row.subject || '')}</div>` +
      `<div class="outbox-meta">To: ${escapeHtml(row.to_name || '')} &lt;${escapeHtml(row.to_email || '')}&gt; &middot; queued ${escapeHtml(when)}</div>` +
      (stale ? `<div class="outbox-warn">This estimate is already marked ${escapeHtml(QUOTE_STATUS_LABELS[q.status] || q.status)}. You probably should NOT send this.</div>` : '') +
      (row.error ? `<div class="outbox-warn">Last send failed: ${escapeHtml(row.error)}</div>` : '') +
      `<details><summary>Preview email</summary><iframe sandbox="" class="outbox-frame"></iframe></details>` +
      `<div class="outbox-actions">` +
      `<button type="button" class="btn btn-primary" data-act="send">${row.kind === 'autocharge' ? 'Approve &amp; notify customer' : 'Send'}</button>` +
      (row.kind === 'autocharge' ? `<button type="button" class="btn btn-ghost" data-act="open-invoice">Open invoice</button>` : '') +
      `<button type="button" class="btn btn-ghost" data-act="skip">Don't send</button>` +
      (row.quote_id ? `<button type="button" class="btn btn-ghost" data-act="approved">Customer accepted</button><button type="button" class="btn btn-ghost" data-act="declined">Customer declined</button>` : '') +
      `</div>`;
    card.querySelector('iframe').srcdoc = row.html || '';
    list.appendChild(card);
  });
}

function renderOutboxHistory(rows) {
  const wrap = document.getElementById('outbox-history');
  const list = document.getElementById('outbox-history-list');
  if (!wrap || !list) return;
  list.innerHTML = '';
  wrap.hidden = !rows.length;
  rows.forEach((r) => {
    const d = document.createElement('div');
    d.className = 'outbox-history-row';
    const when = r.decided_at ? new Date(r.decided_at).toLocaleDateString() : '';
    d.textContent = `${r.status === 'sent' ? 'Sent' : 'Skipped'} ${when} — ${r.to_name || r.to_email}: ${r.subject}`;
    list.appendChild(d);
  });
}

document.addEventListener('click', async (e) => {
  const refresh = e.target.closest('#btn-outbox-refresh');
  if (refresh) { await loadOutbox(); return; }
  const btn = e.target.closest('.outbox-card [data-act]');
  if (!btn) return;
  const card = btn.closest('.outbox-card');
  const row = outboxPending.find((r) => String(r.id) === card.dataset.id);
  if (!row) return;
  const act = btn.dataset.act;
  const q = outboxQuoteFor(row);
  try {
    if (act === 'send') {
      if (q && (q.status === 'approved' || q.status === 'declined') &&
          !confirm('This estimate is already marked ' + (QUOTE_STATUS_LABELS[q.status] || q.status) + '. Send the email anyway?')) return;
      if (row.kind === 'autocharge') {
        if (!confirm('Email ' + (row.to_name || 'the customer') + ' their invoice now, and charge their saved card in a few days?')) return;
        btn.disabled = true; btn.textContent = 'Working...';
        const approved = await window.api.autopay.approveCharge(row.id);
        if (!approved || approved.ok === false) {
          alert('Could not approve: ' + ((approved && approved.error) || 'unknown error'));
        } else {
          alert('Done. The customer was emailed, and the card will be charged on ' + approved.chargeOn + '.');
        }
        await loadOutbox();
        if (typeof loadInvoices === 'function') await loadInvoices();
        return;
      }
      if (!confirm('Send this email to ' + (row.to_email || 'the customer') + ' now?')) return;
      btn.disabled = true; btn.textContent = 'Sending...';
      const result = await window.api.outbox.send(row.id);
      if (!result || result.ok === false) {
        alert('Could not send: ' + ((result && result.error) || 'unknown error'));
      }
    } else if (act === 'open-invoice') {
      const inv = invoices.find((i) => String(i.id) === String(row.invoice_id));
      if (inv) openInvoiceDrawer(inv); else alert('Could not find that invoice.');
      return;
    } else if (act === 'skip') {
      await window.api.outbox.discard(row.id);
    } else if (act === 'approved' || act === 'declined') {
      const label = act === 'approved' ? 'accepted' : 'declined';
      if (!confirm('Mark this estimate as ' + label + ' and remove its waiting emails?')) return;
      await window.api.outbox.markQuote(row.quote_id, act);
      if (typeof loadQuotes === 'function') await loadQuotes();
    }
  } catch (err) {
    alert('Something went wrong: ' + (err && err.message ? err.message : err));
  }
  await loadOutbox();
});

setInterval(() => { loadOutbox().catch(() => {}); }, 120000);

// TODAY-PATCH: the Today screen (home page)
function todayDateStr(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + (offsetDays || 0));
  return dateStr(d);
}

function renderToday() {
  const root = document.getElementById('view-today');
  if (!root) return;
  const today = todayDateStr(0);
  const tomorrow = todayDateStr(1);
  document.getElementById('today-date').textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

  // ---- Today's jobs ----
  const todays = (jobs || [])
    .filter((j) => j.scheduled_date === today && j.status !== 'cancelled')
    .sort((a, b) => String(a.scheduled_time || '99').localeCompare(String(b.scheduled_time || '99')));
  const tomorrowCount = (jobs || []).filter((j) => j.scheduled_date === tomorrow && j.status !== 'cancelled').length;
  let html = '';
  if (!todays.length) html += '<p class="today-empty">No jobs scheduled today.</p>';
  todays.forEach((j) => {
    html += `<div class="today-row" data-job="${j.id}">` +
      `<div class="today-time">${escapeHtml(formatTimeRange(j.scheduled_time, j.scheduled_time_end) || 'Any time')}</div>` +
      `<div class="today-main"><div class="today-title">${escapeHtml(j.title || 'Job')}</div>` +
      `<div class="today-sub">${escapeHtml(j.customer_name || '')} &middot; ${escapeHtml(STATUS_LABELS[j.status] || j.status || '')}</div></div>` +
      `<span class="today-arrow">&rsaquo;</span></div>`;
  });
  html += `<p class="today-foot">Tomorrow: ${tomorrowCount} job${tomorrowCount === 1 ? '' : 's'}</p>`;
  document.getElementById('today-jobs').innerHTML = html;

  // ---- Waiting for your OK ----
  const pending = typeof outboxPending !== 'undefined' ? outboxPending : [];
  let ap = '';
  if (!pending.length) {
    ap = '<p class="today-empty">Nothing waiting for you.</p>';
  } else {
    const counts = {};
    pending.forEach((r) => { counts[r.kind] = (counts[r.kind] || 0) + 1; });
    Object.keys(counts).forEach((k) => {
      const label = (typeof OUTBOX_KIND_LABELS !== 'undefined' && OUTBOX_KIND_LABELS[k]) || k;
      ap += `<div class="today-line"><strong>${counts[k]}</strong> ${escapeHtml(label)}</div>`;
    });
    ap += '<button class="btn btn-primary today-btn" type="button" data-goto="reminders">Review now</button>';
  }
  document.getElementById('today-approvals').innerHTML = ap;

  // ---- Unpaid invoices ----
  const unpaid = (invoices || []).filter((i) => i.status === 'unpaid');
  const overdue = unpaid.filter((i) => i.due_date && i.due_date < today);
  const sum = unpaid.reduce((s, i) => s + Number(i.total || 0), 0);
  let inv = `<p class="today-big">${formatCurrency(sum)}</p><p class="today-sub">${unpaid.length} unpaid${overdue.length ? ` &middot; <span class="today-bad">${overdue.length} overdue</span>` : ''}</p>`;
  unpaid
    .slice()
    .sort((a, b) => String(a.due_date || '9999').localeCompare(String(b.due_date || '9999')))
    .slice(0, 5)
    .forEach((i) => {
      const late = i.due_date && i.due_date < today;
      inv += `<div class="today-row" data-invoice="${i.id}"><div class="today-main"><div class="today-title">I-${escapeHtml(i.number)} &middot; ${escapeHtml(i.customer_name || '')}</div>` +
        `<div class="today-sub ${late ? 'today-bad' : ''}">${i.due_date ? (late ? 'Overdue since ' : 'Due ') + escapeHtml(i.due_date) : 'No due date'}</div></div>` +
        `<div class="today-amt">${formatCurrency(i.total)}</div></div>`;
    });
  if (unpaid.length > 5) inv += '<button class="btn btn-ghost today-btn" type="button" data-goto="invoices">See all invoices</button>';
  document.getElementById('today-invoices').innerHTML = inv;

  // ---- One ranked list of the next useful actions ----
  const permitLead = (lead) => typeof isPotentialPermitLead === 'function' && isPotentialPermitLead(lead);
  const regularLeads = (leads || []).filter((lead) => !permitLead(lead));
  const newLeads = regularLeads.filter((lead) => lead.status === 'new').length;
  const dueFollowups = regularLeads.filter((lead) => lead.follow_up_date && lead.follow_up_date <= today && !['converted', 'lost'].includes(lead.status)).length;
  const permitLeads = (leads || []).filter(permitLead).filter((lead) => !['converted', 'lost'].includes(lead.status)).length;
  const waiting = (quotes || []).filter((quote) => quote.status === 'sent').length;
  const lateInvoices = (invoices || []).filter((invoice) => invoice.status === 'unpaid' && invoice.due_date && invoice.due_date < today).length;
  const unscheduled = (jobs || []).filter((job) => !job.scheduled_date && job.status !== 'cancelled').length;
  const unanswered = typeof missedCalls !== 'undefined' ? missedCalls.length : 0;
  const approvals = typeof outboxPending !== 'undefined' ? outboxPending.length : 0;
  const actions = [
    { count: unanswered, label: 'missed calls or texts to answer', detail: 'Call back or reply', view: 'today' },
    { count: lateInvoices, label: 'overdue invoice' + (lateInvoices === 1 ? '' : 's'), detail: 'Review what is outstanding', view: 'invoices' },
    { count: dueFollowups, label: 'lead follow-up' + (dueFollowups === 1 ? '' : 's') + ' due', detail: 'Continue the conversation', view: 'leads' },
    { count: newLeads, label: 'new lead' + (newLeads === 1 ? '' : 's'), detail: 'Make first contact or set a follow-up', view: 'leads' },
    { count: waiting, label: 'estimate' + (waiting === 1 ? '' : 's') + ' awaiting a response', detail: 'Check sent estimates', view: 'quotes' },
    { count: approvals, label: 'item' + (approvals === 1 ? '' : 's') + ' waiting for your OK', detail: 'Review queued messages or charges', view: 'reminders' },
    { count: unscheduled, label: 'job' + (unscheduled === 1 ? '' : 's') + ' without a date', detail: 'Set the next visit', view: 'jobs' },
    { count: permitLeads, label: 'permit lead' + (permitLeads === 1 ? '' : 's') + ' to review', detail: 'Review potential construction leads', view: 'potential-leads' },
  ].filter((action) => action.count > 0);
  document.getElementById('today-attention').innerHTML = actions.length
    ? actions.slice(0, 6).map((action) =>
      `<button class="today-row action-queue-row" type="button" data-goto="${action.view}"><span class="action-queue-count">${action.count}</span><span class="today-main"><span class="today-title">${escapeHtml(action.label)}</span><span class="today-sub">${escapeHtml(action.detail)}</span></span><span class="today-arrow">&rsaquo;</span></button>`
    ).join('')
    : '<p class="today-empty">You’re clear. No follow-ups or approvals need attention right now.</p>';

  if (typeof window.renderTodayMissed === 'function') window.renderTodayMissed();
}

document.getElementById('view-today').addEventListener('click', async (e) => {
  const go = e.target.closest('[data-goto]');
  if (go) {
    const nav = document.querySelector(`.nav-item[data-view="${go.dataset.goto}"]`);
    if (nav) nav.click();
    return;
  }
  const jobRow = e.target.closest('[data-job]');
  if (jobRow) {
    const job = jobs.find((j) => String(j.id) === jobRow.dataset.job);
    if (job) openJobDrawer(job);
    return;
  }
  const invRow = e.target.closest('[data-invoice]');
  if (invRow) {
    const full = await window.api.invoices.get(invRow.dataset.invoice);
    openInvoiceDrawer(full);
  }
});
document.getElementById('btn-today-refresh').addEventListener('click', async () => {
  try { await Promise.all([loadJobs(), loadInvoices(), loadQuotes(), loadLeads(), loadOutbox()]); } catch (err) { /* ignore */ }
  renderToday();
});
document.querySelector('.nav-item[data-view="today"]').addEventListener('click', renderToday);

// Keep Today fresh whenever the underlying lists reload.
['loadJobs', 'loadInvoices', 'loadQuotes', 'loadLeads', 'loadOutbox'].forEach((name) => {
  const original = globalThis[name];
  if (typeof original !== 'function') return;
  globalThis[name] = async function (...args) {
    const result = await original.apply(this, args);
    try { renderToday(); } catch (err) { /* ignore */ }
    return result;
  };
});

// CALLS-REVIEWS-PATCH: missed-call list + review request texts
const REVIEW_PAGE_URL = 'https://ecohaven-solutions.github.io/jobber-clone-4/quote-page/review.html';
const ESTIMATE_FORM_URL = 'https://ecohaven-solutions.github.io/jobber-clone-4/quote-page/';

function crFirstName(name) {
  const full = String(name || '').trim();
  if (!full) return '';
  return /llc|inc\b|corp|company|\bco\b|&|\band\b/i.test(full) ? full : full.split(/\s+/)[0];
}

// ---- Text review request (completed jobs) ----
document.getElementById('btn-text-review').addEventListener('click', async () => {
  if (!editingJobId) return;
  const customer = customers.find((c) => c.id === Number(jobForm.elements.customer_id.value));
  if (!customer || !customer.phone) {
    alert('This customer has no phone number on file.');
    return;
  }
  const first = crFirstName(customer.name);
  const link = REVIEW_PAGE_URL + (first ? '?n=' + encodeURIComponent(first) : '');
  const text = `Hi ${first || 'there'}, thank you for choosing EcoHaven Solutions LLC! If you have a minute, would you mind sharing how we did? It only takes a moment: ${link}`;
  try { await navigator.clipboard.writeText(text); } catch (err) { /* optional */ }
  // Remember we asked, so the review email campaign skips them (quietly ignored if it fails).
  try { await sb.from('jobs').update({ review_requested: 1 }).eq('id', editingJobId); } catch (err) { /* ignore */ }
  try { await sb.from('customers').update({ review_requested_at: new Date().toISOString() }).eq('id', customer.id); } catch (err) { /* ignore */ }
  openTextCompose(customer.phone, text);
});

// ---- Missed calls (shown on the Today screen) ----
let missedCalls = [];

function missedTimeAgo(iso) {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function updateTodayBadge() {
  const nav = document.querySelector('.nav-item[data-view="today"]');
  if (!nav) return;
  let badge = document.getElementById('today-badge');
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'nav-badge';
    badge.id = 'today-badge';
    nav.appendChild(badge);
  }
  badge.textContent = String(missedCalls.length);
  badge.hidden = missedCalls.length === 0;
}

function renderMissedCalls() {
  // TEXTS-PATCH: shows missed calls AND incoming texts
  updateTodayBadge();
  const wrap = document.getElementById('today-missed-wrap');
  if (!wrap) return;
  if (!missedCalls.length) {
    wrap.innerHTML = '<div class="today-card"><h2>Missed calls &amp; texts</h2><p class="today-empty">Nothing to answer.</p></div>';
    return;
  }
  let html = '<div class="today-card"><h2>Missed calls &amp; texts</h2>';
  missedCalls.forEach((m) => {
    const isText = m.kind === 'text';
    const known = m.customer_id ? 'Customer' : (m.name ? 'Lead' : 'New number');
    const digits = String(m.phone_digits || '');
    const tel = digits.length === 10 ? `+1${digits}` : digits;
    const old = Date.now() - new Date(m.created_at).getTime() > 24 * 3600 * 1000;
    html += `<div class="missed-row" data-id="${m.id}">` +
      `<div class="today-title">${isText ? 'Text from ' : ''}${escapeHtml(m.name || m.phone)}${m.call_count > 1 ? ` <span class="today-bad">&times;${m.call_count}</span>` : ''}</div>` +
      `<div class="today-sub">${escapeHtml(m.phone)} &middot; ${escapeHtml(missedTimeAgo(m.created_at))} &middot; ${known}${old ? ' &middot; <span class="today-bad">over 24 hours</span>' : ''}</div>` +
      (isText && m.body ? `<div class="missed-body">&ldquo;${escapeHtml(m.body)}&rdquo;</div>` : '') +
      `<div class="missed-actions">` +
      `<a class="btn btn-primary" data-act="call" href="tel:${escapeHtml(tel)}">Call back</a>` +
      (isText
        ? `<button class="btn btn-ghost" type="button" data-act="reply">Reply</button>`
        : `<button class="btn btn-ghost" type="button" data-act="text">Text estimate form</button>`) +
      `<button class="btn btn-ghost" type="button" data-act="open">Details</button>` +
      `<button class="btn btn-ghost" type="button" data-act="done">Done</button>` +
      `<button class="btn btn-ghost" type="button" data-act="dismiss">Dismiss</button>` +
      `</div></div>`;
  });
  html += '</div>';
  wrap.innerHTML = html;
}
window.renderTodayMissed = renderMissedCalls;

async function loadMissedCalls() {
  try {
    const r = await sb.from('missed_calls').select('*').eq('status', 'new').order('created_at', { ascending: false }).limit(30);
    missedCalls = r.error ? [] : (r.data || []);
  } catch (err) {
    missedCalls = [];
  }
  renderMissedCalls();
}

async function setMissedStatus(id, status) {
  try {
    await sb.from('missed_calls').update({ status, handled_at: new Date().toISOString() }).eq('id', id);
  } catch (err) { /* ignore */ }
  setTimeout(() => {
    missedCalls = missedCalls.filter((m) => String(m.id) !== String(id));
    renderMissedCalls();
  }, 400);
}

document.getElementById('today-missed-wrap').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const row = btn.closest('.missed-row');
  const m = missedCalls.find((x) => String(x.id) === row.dataset.id);
  if (!m) return;
  const act = btn.dataset.act;
  if (act === 'call') {
    setMissedStatus(m.id, 'handled'); // the phone dialer opens through the link itself
  } else if (act === 'text') {
    const first = crFirstName(m.customer_id ? m.name : (m.name && !/^Missed call/i.test(m.name) ? m.name : ''));
    const text = `Hi${first ? ' ' + first : ''}, this is EcoHaven Solutions LLC returning your call. If you'd like a quick estimate, you can request one here: ${ESTIMATE_FORM_URL}`;
    try { navigator.clipboard.writeText(text).catch(() => {}); } catch (err) { /* optional */ }
    openTextCompose(m.phone, text);
    setMissedStatus(m.id, 'handled');
  } else if (act === 'reply') {
    openTextCompose(m.phone, '');
    setMissedStatus(m.id, 'handled');
  } else if (act === 'open') {
    if (m.customer_id) {
      const c = customers.find((x) => x.id === m.customer_id);
      if (c) { document.querySelector('.nav-item[data-view="customers"]').click(); openCustomerDrawer(c); }
    } else if (m.lead_id) {
      const l = leads.find((x) => x.id === m.lead_id);
      if (l) { document.querySelector('.nav-item[data-view="leads"]').click(); openLeadDrawer(l); }
    }
  } else if (act === 'done') {
    setMissedStatus(m.id, 'handled');
  } else if (act === 'dismiss') {
    // Spam / wrong number: also remove the lead we auto-created for it (only if untouched).
    if (m.lead_id && /^Missed call/i.test(m.name || '')) {
      sb.from('leads').delete().eq('id', m.lead_id).eq('source', 'Missed call').eq('status', 'new')
        .then(() => { if (typeof loadLeads === 'function') loadLeads(); })
        .catch(() => {});
    }
    setMissedStatus(m.id, 'dismissed');
  }
});

// Keep the list fresh.
setTimeout(loadMissedCalls, 2000);
setInterval(loadMissedCalls, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadMissedCalls(); });
const _todayNav = document.querySelector('.nav-item[data-view="today"]');
if (_todayNav) _todayNav.addEventListener('click', loadMissedCalls);
const _todayRefresh = document.getElementById('btn-today-refresh');
if (_todayRefresh) _todayRefresh.addEventListener('click', loadMissedCalls);

// ===================== Init =====================

(async function init() {
  // A fresh Supabase access token can be issued a fraction of a second
  // ahead of PostgREST's clock. Retry this transient PGRST303 before
  // allowing startup to fail with an unhandled promise rejection.
  for (let attempt = 0; ; attempt++) {
    try {
      await loadCustomers();
      break;
    } catch (error) {
      const message = String(error && error.message || error);
      if (attempt >= 2 || !/JWT issued at future|PGRST303/i.test(message)) throw error;
      await new Promise(resolve => setTimeout(resolve, 750));
    }
  }
  await loadLeads();
  await loadJobs();
  await loadQuotes();
  await loadInvoices();
  await loadExpenses();
  await loadMileage();
  await loadEmployees();
  await loadTimesheet();
  await loadTemplates();
  await loadSettings();
  await loadReportYears();
  await loadReminders();
  await loadOutbox();

  if (window.api.app && window.api.app.getPhoneAccessUrl) {
    const url = await window.api.app.getPhoneAccessUrl();
    if (url) {
      const el = document.getElementById('phone-access-url');
      el.textContent = `Phone: ${url}`;
      el.hidden = false;
    }
  }

  if (window.api.app && window.api.app.getCalendarUrl) {
    const calUrl = await window.api.app.getCalendarUrl();
    if (calUrl) {
      document.getElementById('calendar-url-display').value = calUrl;
    }
  }

  if (!window.api.isElectron && window.api.auth) {
    const signOutWrap = document.getElementById('sign-out-wrap');
    signOutWrap.hidden = false;
    document.getElementById('btn-sign-out').addEventListener('click', (e) => {
      e.preventDefault();
      window.api.auth.logout();
    });
  }

  if (window.initRouteMap) window.initRouteMap();
  // TODAY-PATCH: open on the Today screen
  try { document.querySelector('.nav-item[data-view="today"]').click(); } catch (err) { /* ignore */ }
})();

/* MYQR-PATCH: full-screen "scan to save my contact" page */
(function () {
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 65 65" shape-rendering="crispEdges"><rect width="65" height="65" fill="#fff"/><path fill="#1f1f1d" d="M4 4h7v1h-7zM15 4h1v1h-1zM18 4h2v1h-2zM23 4h2v1h-2zM27 4h3v1h-3zM33 4h2v1h-2zM37 4h1v1h-1zM39 4h1v1h-1zM41 4h1v1h-1zM43 4h6v1h-6zM50 4h2v1h-2zM54 4h7v1h-7zM4 5h1v1h-1zM10 5h1v1h-1zM14 5h2v1h-2zM17 5h2v1h-2zM20 5h3v1h-3zM24 5h2v1h-2zM29 5h2v1h-2zM35 5h1v1h-1zM37 5h1v1h-1zM40 5h1v1h-1zM44 5h1v1h-1zM49 5h1v1h-1zM51 5h1v1h-1zM54 5h1v1h-1zM60 5h1v1h-1zM4 6h1v1h-1zM6 6h3v1h-3zM10 6h1v1h-1zM12 6h2v1h-2zM17 6h2v1h-2zM20 6h5v1h-5zM26 6h1v1h-1zM29 6h1v1h-1zM31 6h1v1h-1zM34 6h2v1h-2zM40 6h3v1h-3zM44 6h2v1h-2zM49 6h3v1h-3zM54 6h1v1h-1zM56 6h3v1h-3zM60 6h1v1h-1zM4 7h1v1h-1zM6 7h3v1h-3zM10 7h1v1h-1zM12 7h3v1h-3zM20 7h4v1h-4zM25 7h1v1h-1zM28 7h3v1h-3zM34 7h1v1h-1zM37 7h4v1h-4zM42 7h2v1h-2zM45 7h1v1h-1zM47 7h1v1h-1zM51 7h1v1h-1zM54 7h1v1h-1zM56 7h3v1h-3zM60 7h1v1h-1zM4 8h1v1h-1zM6 8h3v1h-3zM10 8h1v1h-1zM12 8h2v1h-2zM15 8h2v1h-2zM19 8h1v1h-1zM23 8h2v1h-2zM26 8h1v1h-1zM28 8h1v1h-1zM30 8h6v1h-6zM37 8h1v1h-1zM39 8h1v1h-1zM45 8h2v1h-2zM48 8h1v1h-1zM51 8h1v1h-1zM54 8h1v1h-1zM56 8h3v1h-3zM60 8h1v1h-1zM4 9h1v1h-1zM10 9h1v1h-1zM12 9h2v1h-2zM17 9h1v1h-1zM20 9h1v1h-1zM22 9h2v1h-2zM25 9h1v1h-1zM27 9h1v1h-1zM29 9h2v1h-2zM34 9h1v1h-1zM38 9h2v1h-2zM41 9h3v1h-3zM47 9h1v1h-1zM50 9h1v1h-1zM54 9h1v1h-1zM60 9h1v1h-1zM4 10h7v1h-7zM12 10h1v1h-1zM14 10h1v1h-1zM16 10h1v1h-1zM18 10h1v1h-1zM20 10h1v1h-1zM22 10h1v1h-1zM24 10h1v1h-1zM26 10h1v1h-1zM28 10h1v1h-1zM30 10h1v1h-1zM32 10h1v1h-1zM34 10h1v1h-1zM36 10h1v1h-1zM38 10h1v1h-1zM40 10h1v1h-1zM42 10h1v1h-1zM44 10h1v1h-1zM46 10h1v1h-1zM48 10h1v1h-1zM50 10h1v1h-1zM52 10h1v1h-1zM54 10h7v1h-7zM12 11h2v1h-2zM18 11h2v1h-2zM28 11h3v1h-3zM34 11h1v1h-1zM37 11h1v1h-1zM40 11h1v1h-1zM43 11h2v1h-2zM48 11h2v1h-2zM51 11h1v1h-1zM4 12h1v1h-1zM6 12h5v1h-5zM13 12h1v1h-1zM15 12h2v1h-2zM19 12h1v1h-1zM22 12h1v1h-1zM24 12h2v1h-2zM30 12h5v1h-5zM37 12h2v1h-2zM40 12h1v1h-1zM45 12h3v1h-3zM52 12h1v1h-1zM54 12h5v1h-5zM6 13h3v1h-3zM11 13h1v1h-1zM15 13h1v1h-1zM17 13h1v1h-1zM19 13h3v1h-3zM27 13h2v1h-2zM30 13h1v1h-1zM32 13h4v1h-4zM39 13h2v1h-2zM44 13h5v1h-5zM51 13h3v1h-3zM55 13h1v1h-1zM57 13h1v1h-1zM59 13h2v1h-2zM5 14h2v1h-2zM9 14h2v1h-2zM12 14h1v1h-1zM14 14h1v1h-1zM17 14h5v1h-5zM23 14h1v1h-1zM26 14h3v1h-3zM30 14h8v1h-8zM39 14h1v1h-1zM42 14h1v1h-1zM44 14h1v1h-1zM46 14h1v1h-1zM51 14h2v1h-2zM55 14h1v1h-1zM57 14h1v1h-1zM7 15h3v1h-3zM16 15h1v1h-1zM18 15h3v1h-3zM24 15h6v1h-6zM33 15h1v1h-1zM37 15h9v1h-9zM49 15h1v1h-1zM51 15h2v1h-2zM54 15h7v1h-7zM4 16h1v1h-1zM6 16h5v1h-5zM12 16h5v1h-5zM20 16h1v1h-1zM23 16h1v1h-1zM26 16h1v1h-1zM28 16h1v1h-1zM30 16h2v1h-2zM34 16h2v1h-2zM37 16h4v1h-4zM42 16h2v1h-2zM45 16h1v1h-1zM47 16h1v1h-1zM50 16h2v1h-2zM57 16h2v1h-2zM60 16h1v1h-1zM4 17h1v1h-1zM11 17h4v1h-4zM17 17h4v1h-4zM23 17h1v1h-1zM25 17h1v1h-1zM27 17h1v1h-1zM29 17h2v1h-2zM33 17h2v1h-2zM39 17h3v1h-3zM43 17h6v1h-6zM51 17h3v1h-3zM57 17h1v1h-1zM4 18h2v1h-2zM8 18h4v1h-4zM15 18h2v1h-2zM21 18h1v1h-1zM25 18h2v1h-2zM30 18h2v1h-2zM34 18h2v1h-2zM37 18h1v1h-1zM40 18h4v1h-4zM47 18h2v1h-2zM50 18h3v1h-3zM54 18h1v1h-1zM58 18h2v1h-2zM4 19h1v1h-1zM7 19h3v1h-3zM11 19h1v1h-1zM14 19h1v1h-1zM17 19h1v1h-1zM19 19h1v1h-1zM25 19h3v1h-3zM29 19h2v1h-2zM32 19h1v1h-1zM36 19h4v1h-4zM41 19h1v1h-1zM43 19h1v1h-1zM45 19h2v1h-2zM48 19h1v1h-1zM52 19h4v1h-4zM58 19h1v1h-1zM60 19h1v1h-1zM7 20h1v1h-1zM10 20h3v1h-3zM14 20h1v1h-1zM16 20h2v1h-2zM22 20h6v1h-6zM31 20h1v1h-1zM37 20h1v1h-1zM40 20h2v1h-2zM45 20h3v1h-3zM49 20h3v1h-3zM54 20h1v1h-1zM57 20h1v1h-1zM59 20h1v1h-1zM4 21h3v1h-3zM8 21h2v1h-2zM11 21h2v1h-2zM14 21h1v1h-1zM16 21h3v1h-3zM20 21h3v1h-3zM25 21h1v1h-1zM27 21h2v1h-2zM30 21h2v1h-2zM33 21h2v1h-2zM36 21h1v1h-1zM44 21h5v1h-5zM51 21h2v1h-2zM55 21h3v1h-3zM60 21h1v1h-1zM4 22h2v1h-2zM7 22h2v1h-2zM10 22h2v1h-2zM16 22h2v1h-2zM19 22h1v1h-1zM23 22h2v1h-2zM26 22h1v1h-1zM28 22h1v1h-1zM30 22h1v1h-1zM32 22h11v1h-11zM44 22h3v1h-3zM49 22h6v1h-6zM57 22h1v1h-1zM6 23h3v1h-3zM12 23h1v1h-1zM14 23h1v1h-1zM16 23h1v1h-1zM20 23h3v1h-3zM28 23h2v1h-2zM32 23h2v1h-2zM35 23h2v1h-2zM38 23h1v1h-1zM40 23h2v1h-2zM43 23h1v1h-1zM46 23h2v1h-2zM50 23h6v1h-6zM57 23h4v1h-4zM5 24h4v1h-4zM10 24h1v1h-1zM12 24h1v1h-1zM15 24h2v1h-2zM18 24h1v1h-1zM23 24h1v1h-1zM25 24h2v1h-2zM28 24h3v1h-3zM35 24h1v1h-1zM39 24h2v1h-2zM45 24h3v1h-3zM49 24h1v1h-1zM52 24h1v1h-1zM54 24h1v1h-1zM59 24h2v1h-2zM5 25h1v1h-1zM7 25h3v1h-3zM11 25h1v1h-1zM13 25h2v1h-2zM16 25h1v1h-1zM18 25h1v1h-1zM20 25h1v1h-1zM23 25h3v1h-3zM28 25h2v1h-2zM32 25h2v1h-2zM35 25h1v1h-1zM37 25h1v1h-1zM40 25h1v1h-1zM45 25h2v1h-2zM51 25h2v1h-2zM58 25h1v1h-1zM5 26h1v1h-1zM7 26h1v1h-1zM9 26h4v1h-4zM15 26h3v1h-3zM19 26h2v1h-2zM22 26h2v1h-2zM27 26h2v1h-2zM32 26h1v1h-1zM34 26h1v1h-1zM37 26h1v1h-1zM39 26h1v1h-1zM41 26h2v1h-2zM45 26h1v1h-1zM49 26h1v1h-1zM51 26h1v1h-1zM53 26h4v1h-4zM59 26h1v1h-1zM6 27h1v1h-1zM8 27h1v1h-1zM12 27h1v1h-1zM15 27h4v1h-4zM20 27h4v1h-4zM25 27h3v1h-3zM29 27h1v1h-1zM32 27h1v1h-1zM42 27h1v1h-1zM44 27h2v1h-2zM47 27h1v1h-1zM49 27h1v1h-1zM52 27h1v1h-1zM55 27h5v1h-5zM5 28h1v1h-1zM9 28h4v1h-4zM15 28h5v1h-5zM23 28h1v1h-1zM25 28h3v1h-3zM30 28h1v1h-1zM34 28h7v1h-7zM42 28h2v1h-2zM46 28h2v1h-2zM49 28h1v1h-1zM53 28h2v1h-2zM58 28h2v1h-2zM4 29h1v1h-1zM6 29h4v1h-4zM12 29h2v1h-2zM15 29h2v1h-2zM18 29h4v1h-4zM23 29h9v1h-9zM33 29h2v1h-2zM36 29h2v1h-2zM39 29h1v1h-1zM44 29h3v1h-3zM48 29h1v1h-1zM51 29h3v1h-3zM56 29h1v1h-1zM5 30h10v1h-10zM17 30h3v1h-3zM21 30h2v1h-2zM24 30h1v1h-1zM29 30h8v1h-8zM38 30h1v1h-1zM40 30h6v1h-6zM48 30h1v1h-1zM50 30h8v1h-8zM59 30h1v1h-1zM4 31h1v1h-1zM6 31h3v1h-3zM12 31h2v1h-2zM16 31h4v1h-4zM23 31h1v1h-1zM27 31h1v1h-1zM30 31h1v1h-1zM34 31h1v1h-1zM40 31h5v1h-5zM46 31h1v1h-1zM48 31h2v1h-2zM52 31h1v1h-1zM56 31h1v1h-1zM58 31h1v1h-1zM60 31h1v1h-1zM5 32h1v1h-1zM8 32h1v1h-1zM10 32h1v1h-1zM12 32h3v1h-3zM19 32h2v1h-2zM23 32h2v1h-2zM26 32h1v1h-1zM30 32h1v1h-1zM32 32h1v1h-1zM34 32h1v1h-1zM37 32h1v1h-1zM40 32h2v1h-2zM45 32h1v1h-1zM47 32h1v1h-1zM49 32h4v1h-4zM54 32h1v1h-1zM56 32h1v1h-1zM58 32h1v1h-1zM60 32h1v1h-1zM4 33h3v1h-3zM8 33h1v1h-1zM12 33h2v1h-2zM16 33h1v1h-1zM19 33h1v1h-1zM22 33h2v1h-2zM25 33h6v1h-6zM34 33h1v1h-1zM37 33h1v1h-1zM40 33h1v1h-1zM45 33h2v1h-2zM48 33h1v1h-1zM52 33h1v1h-1zM56 33h1v1h-1zM58 33h3v1h-3zM8 34h10v1h-10zM21 34h1v1h-1zM24 34h3v1h-3zM28 34h7v1h-7zM36 34h2v1h-2zM40 34h1v1h-1zM42 34h3v1h-3zM46 34h4v1h-4zM52 34h5v1h-5zM5 35h1v1h-1zM8 35h1v1h-1zM11 35h1v1h-1zM13 35h5v1h-5zM19 35h4v1h-4zM25 35h1v1h-1zM27 35h3v1h-3zM32 35h1v1h-1zM35 35h1v1h-1zM38 35h1v1h-1zM40 35h1v1h-1zM44 35h2v1h-2zM54 35h1v1h-1zM56 35h5v1h-5zM5 36h1v1h-1zM7 36h2v1h-2zM10 36h1v1h-1zM12 36h1v1h-1zM16 36h1v1h-1zM22 36h3v1h-3zM27 36h2v1h-2zM32 36h1v1h-1zM34 36h2v1h-2zM37 36h6v1h-6zM45 36h3v1h-3zM49 36h1v1h-1zM53 36h1v1h-1zM58 36h1v1h-1zM60 36h1v1h-1zM4 37h5v1h-5zM11 37h1v1h-1zM13 37h1v1h-1zM15 37h2v1h-2zM20 37h1v1h-1zM24 37h2v1h-2zM28 37h1v1h-1zM31 37h1v1h-1zM33 37h1v1h-1zM35 37h1v1h-1zM37 37h1v1h-1zM39 37h1v1h-1zM46 37h1v1h-1zM48 37h1v1h-1zM51 37h3v1h-3zM7 38h1v1h-1zM9 38h2v1h-2zM12 38h2v1h-2zM15 38h2v1h-2zM20 38h1v1h-1zM22 38h1v1h-1zM25 38h10v1h-10zM36 38h1v1h-1zM38 38h1v1h-1zM40 38h1v1h-1zM42 38h1v1h-1zM46 38h2v1h-2zM49 38h2v1h-2zM52 38h1v1h-1zM57 38h1v1h-1zM59 38h2v1h-2zM4 39h1v1h-1zM7 39h3v1h-3zM14 39h1v1h-1zM16 39h2v1h-2zM19 39h1v1h-1zM21 39h1v1h-1zM23 39h1v1h-1zM25 39h2v1h-2zM28 39h1v1h-1zM30 39h2v1h-2zM36 39h2v1h-2zM39 39h1v1h-1zM43 39h1v1h-1zM46 39h2v1h-2zM51 39h1v1h-1zM53 39h6v1h-6zM7 40h4v1h-4zM12 40h1v1h-1zM14 40h2v1h-2zM17 40h2v1h-2zM21 40h2v1h-2zM24 40h1v1h-1zM27 40h1v1h-1zM31 40h1v1h-1zM33 40h3v1h-3zM40 40h1v1h-1zM47 40h1v1h-1zM52 40h1v1h-1zM55 40h1v1h-1zM57 40h2v1h-2zM4 41h1v1h-1zM9 41h1v1h-1zM13 41h4v1h-4zM18 41h2v1h-2zM21 41h1v1h-1zM23 41h3v1h-3zM27 41h2v1h-2zM30 41h1v1h-1zM32 41h4v1h-4zM40 41h1v1h-1zM45 41h2v1h-2zM52 41h2v1h-2zM57 41h2v1h-2zM60 41h1v1h-1zM4 42h1v1h-1zM6 42h2v1h-2zM10 42h3v1h-3zM16 42h1v1h-1zM21 42h4v1h-4zM28 42h1v1h-1zM31 42h2v1h-2zM34 42h2v1h-2zM38 42h1v1h-1zM41 42h6v1h-6zM49 42h3v1h-3zM53 42h1v1h-1zM55 42h4v1h-4zM5 43h1v1h-1zM9 43h1v1h-1zM13 43h1v1h-1zM15 43h2v1h-2zM18 43h4v1h-4zM25 43h4v1h-4zM30 43h1v1h-1zM32 43h2v1h-2zM36 43h3v1h-3zM40 43h1v1h-1zM42 43h2v1h-2zM45 43h2v1h-2zM48 43h1v1h-1zM50 43h2v1h-2zM53 43h6v1h-6zM60 43h1v1h-1zM5 44h2v1h-2zM10 44h1v1h-1zM12 44h1v1h-1zM15 44h1v1h-1zM22 44h1v1h-1zM24 44h1v1h-1zM26 44h1v1h-1zM28 44h1v1h-1zM30 44h2v1h-2zM33 44h3v1h-3zM37 44h4v1h-4zM42 44h1v1h-1zM46 44h1v1h-1zM49 44h1v1h-1zM52 44h1v1h-1zM54 44h2v1h-2zM60 44h1v1h-1zM5 45h1v1h-1zM8 45h2v1h-2zM14 45h1v1h-1zM17 45h1v1h-1zM20 45h2v1h-2zM23 45h1v1h-1zM25 45h2v1h-2zM28 45h1v1h-1zM30 45h1v1h-1zM33 45h4v1h-4zM40 45h2v1h-2zM43 45h4v1h-4zM48 45h2v1h-2zM51 45h2v1h-2zM54 45h1v1h-1zM57 45h2v1h-2zM4 46h1v1h-1zM7 46h1v1h-1zM9 46h2v1h-2zM14 46h1v1h-1zM18 46h2v1h-2zM21 46h2v1h-2zM25 46h1v1h-1zM29 46h6v1h-6zM39 46h1v1h-1zM41 46h1v1h-1zM43 46h2v1h-2zM47 46h7v1h-7zM55 46h5v1h-5zM4 47h1v1h-1zM6 47h4v1h-4zM12 47h2v1h-2zM17 47h2v1h-2zM20 47h3v1h-3zM24 47h2v1h-2zM28 47h4v1h-4zM33 47h3v1h-3zM37 47h1v1h-1zM43 47h4v1h-4zM49 47h1v1h-1zM53 47h1v1h-1zM55 47h4v1h-4zM5 48h1v1h-1zM7 48h6v1h-6zM14 48h1v1h-1zM16 48h7v1h-7zM26 48h1v1h-1zM31 48h1v1h-1zM34 48h1v1h-1zM38 48h6v1h-6zM45 48h2v1h-2zM49 48h2v1h-2zM52 48h1v1h-1zM54 48h2v1h-2zM58 48h2v1h-2zM9 49h1v1h-1zM11 49h3v1h-3zM15 49h2v1h-2zM19 49h1v1h-1zM21 49h1v1h-1zM23 49h1v1h-1zM25 49h4v1h-4zM30 49h1v1h-1zM33 49h3v1h-3zM37 49h1v1h-1zM39 49h2v1h-2zM43 49h5v1h-5zM51 49h1v1h-1zM54 49h1v1h-1zM57 49h1v1h-1zM4 50h1v1h-1zM6 50h1v1h-1zM9 50h3v1h-3zM17 50h4v1h-4zM23 50h1v1h-1zM27 50h1v1h-1zM29 50h4v1h-4zM34 50h1v1h-1zM38 50h3v1h-3zM42 50h4v1h-4zM47 50h4v1h-4zM52 50h2v1h-2zM56 50h3v1h-3zM4 51h5v1h-5zM13 51h3v1h-3zM17 51h5v1h-5zM23 51h2v1h-2zM27 51h1v1h-1zM31 51h6v1h-6zM38 51h2v1h-2zM43 51h4v1h-4zM48 51h1v1h-1zM51 51h1v1h-1zM58 51h2v1h-2zM10 52h1v1h-1zM14 52h1v1h-1zM16 52h2v1h-2zM19 52h3v1h-3zM23 52h5v1h-5zM29 52h6v1h-6zM37 52h2v1h-2zM40 52h1v1h-1zM45 52h2v1h-2zM49 52h1v1h-1zM52 52h5v1h-5zM58 52h3v1h-3zM12 53h4v1h-4zM18 53h5v1h-5zM24 53h2v1h-2zM27 53h2v1h-2zM30 53h1v1h-1zM34 53h1v1h-1zM38 53h1v1h-1zM41 53h1v1h-1zM43 53h1v1h-1zM46 53h4v1h-4zM52 53h1v1h-1zM56 53h5v1h-5zM4 54h7v1h-7zM15 54h1v1h-1zM17 54h1v1h-1zM19 54h2v1h-2zM22 54h4v1h-4zM27 54h1v1h-1zM29 54h2v1h-2zM32 54h1v1h-1zM34 54h1v1h-1zM36 54h2v1h-2zM39 54h1v1h-1zM45 54h1v1h-1zM47 54h3v1h-3zM51 54h2v1h-2zM54 54h1v1h-1zM56 54h2v1h-2zM4 55h1v1h-1zM10 55h1v1h-1zM12 55h2v1h-2zM17 55h1v1h-1zM19 55h1v1h-1zM21 55h1v1h-1zM23 55h1v1h-1zM26 55h1v1h-1zM28 55h1v1h-1zM30 55h1v1h-1zM34 55h1v1h-1zM37 55h2v1h-2zM40 55h1v1h-1zM43 55h3v1h-3zM47 55h1v1h-1zM51 55h2v1h-2zM56 55h1v1h-1zM58 55h1v1h-1zM60 55h1v1h-1zM4 56h1v1h-1zM6 56h3v1h-3zM10 56h1v1h-1zM12 56h1v1h-1zM14 56h2v1h-2zM17 56h1v1h-1zM19 56h1v1h-1zM21 56h2v1h-2zM24 56h2v1h-2zM28 56h8v1h-8zM37 56h4v1h-4zM45 56h3v1h-3zM52 56h6v1h-6zM59 56h2v1h-2zM4 57h1v1h-1zM6 57h3v1h-3zM10 57h1v1h-1zM12 57h1v1h-1zM19 57h1v1h-1zM22 57h3v1h-3zM27 57h1v1h-1zM29 57h6v1h-6zM41 57h1v1h-1zM43 57h1v1h-1zM46 57h1v1h-1zM52 57h7v1h-7zM4 58h1v1h-1zM6 58h3v1h-3zM10 58h1v1h-1zM12 58h2v1h-2zM15 58h5v1h-5zM21 58h4v1h-4zM29 58h1v1h-1zM33 58h3v1h-3zM39 58h2v1h-2zM43 58h2v1h-2zM46 58h9v1h-9zM58 58h1v1h-1zM4 59h1v1h-1zM10 59h1v1h-1zM13 59h1v1h-1zM20 59h1v1h-1zM22 59h4v1h-4zM27 59h1v1h-1zM32 59h3v1h-3zM36 59h1v1h-1zM39 59h1v1h-1zM42 59h2v1h-2zM46 59h1v1h-1zM48 59h1v1h-1zM50 59h4v1h-4zM56 59h3v1h-3zM4 60h7v1h-7zM12 60h1v1h-1zM14 60h3v1h-3zM20 60h1v1h-1zM22 60h4v1h-4zM27 60h1v1h-1zM29 60h1v1h-1zM32 60h2v1h-2zM35 60h1v1h-1zM37 60h2v1h-2zM40 60h2v1h-2zM45 60h1v1h-1zM49 60h3v1h-3zM55 60h1v1h-1zM57 60h3v1h-3z"/></svg>';
  let lock = null;
  async function openMyQr() {
    const ov = document.getElementById('myqr-overlay');
    if (!ov) return;
    document.getElementById('myqr-code').innerHTML = SVG;
    ov.hidden = false;
    try { if (navigator.wakeLock) lock = await navigator.wakeLock.request('screen'); } catch (e) {}
  }
  function closeMyQr() {
    const ov = document.getElementById('myqr-overlay');
    if (ov) ov.hidden = true;
    try { if (lock) { lock.release(); lock = null; } } catch (e) {}
  }
  document.addEventListener('click', (e) => {
    if (e.target.closest('#btn-my-qr')) { openMyQr(); return; }
    if (e.target.closest('#myqr-close')) { closeMyQr(); return; }
    if (e.target.id === 'myqr-overlay') closeMyQr();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMyQr(); });
})();

/* RADAR-PATCH: "Possible leads nearby" on the Today screen */
let radarPosts = [];
const RADAR_SCAN_URL = 'https://tudyqzbmlfkgcdfjdhej.supabase.co/functions/v1/scheduled-tasks?only=radar&manual=1';
let radarScanning = false;
let radarNote = '';

function radarAge(iso) {
  if (!iso) return '';
  const h = (Date.now() - new Date(iso).getTime()) / 3600000;
  if (h < 1) return 'just now';
  if (h < 24) return Math.round(h) + 'h ago';
  return Math.round(h / 24) + 'd ago';
}

function radarDraftReply(p) {
  if (p.draft_reply) return p.draft_reply;
  const url = (typeof ESTIMATE_FORM_URL !== 'undefined') ? ESTIMATE_FORM_URL : 'https://ecohaven-solutions.github.io/jobber-clone-4/quote-page/';
  return "Hi! I run EcoHaven Solutions here in the Spokane area - sprinklers, xeriscaping and exterior maintenance. Happy to take a look and give you a free estimate. You can request one here: " + url + " or call/text me at 509-866-6388.";
}

function renderRadar() {
  const wrap = document.getElementById('today-radar-wrap');
  if (!wrap) return;
  const scanBtn = `<button class="btn btn-ghost" type="button" data-act="scan"${radarScanning ? ' disabled' : ''}>${radarScanning ? 'Scanning...' : 'Scan now'}</button>`;
  let html = '<div class="today-card"><h2>Possible leads nearby</h2>';
  if (!radarPosts.length) {
    html += '<p class="today-empty">No new posts yet. The app looks every morning, or you can scan now.</p>';
  }
  radarPosts.forEach((p) => {
    html += `<div class="radar-row" data-id="${p.id}">` +
      `<div class="today-title">${escapeHtml(radarParts(p).headline)}</div>` +
      `<div class="today-sub">${escapeHtml(p.source || '')} &middot; ${escapeHtml(radarAge(p.posted_at || p.created_at))}${p.why ? ' &middot; ' + escapeHtml(p.why) : ''}</div>` +
      radarDetailHtml(p) + /* RADAR-DETAIL-PATCH */
      `<div class="missed-actions">` +
      (p.source_email_url ? `<a class="btn btn-primary" data-act="open-email" href="${escapeHtml(p.source_email_url)}" target="_blank" rel="noopener noreferrer">Open source email</a>` : '') +
      (String(p.url || '').startsWith('note:')
        ? `<a class="btn btn-primary" data-act="open" href="${/next/i.test(p.source || '') ? 'https://nextdoor.com/' : 'https://www.facebook.com/'}" target="_blank" rel="noopener">Open ${escapeHtml(/next/i.test(p.source || '') ? 'Nextdoor' : 'Facebook')}</a>`
        : `<a class="btn btn-primary" data-act="open" href="${escapeHtml(p.url)}" target="_blank" rel="noopener">Open post</a>`) +  /* RADAR-NOTES-PATCH */
      `<button class="btn btn-ghost" type="button" data-act="copy">Copy reply</button>` +
      `<button class="btn btn-ghost" type="button" data-act="add">Add as lead</button>` +
      `<button class="btn btn-ghost" type="button" data-act="dismiss">Dismiss</button>` +
      `</div></div>`;
  });
  html += `<div class="missed-actions" style="margin-top:10px;">${scanBtn}</div>`;
  if (radarNote) html += `<p class="today-sub" style="margin-top:8px;">${escapeHtml(radarNote)}</p>`;
  html += '</div>';
  wrap.innerHTML = html;
}

async function loadRadar() {
  try {
    const r = await sb.from('radar_posts').select('*').eq('status', 'new').order('score', { ascending: false }).order('created_at', { ascending: false }).limit(15);
    radarPosts = r.error ? [] : (r.data || []);
  } catch (err) {
    radarPosts = [];
  }
  renderRadar();
}

async function setRadarStatus(id, status) {
  try { await sb.from('radar_posts').update({ status }).eq('id', id); } catch (err) { /* ignore */ }
  radarPosts = radarPosts.filter((p) => String(p.id) !== String(id));
  renderRadar();
}

async function radarScanNow() {
  radarScanning = true;
  radarNote = '';
  renderRadar();
  try {
    const res = await fetch(RADAR_SCAN_URL);
    const j = await res.json();
    const rd = j.radar || {};
    radarNote = j.ok
      ? `Checked ${rd.checked || 0} posts, found ${rd.added || 0} new possible lead${rd.added === 1 ? '' : 's'}.` + ((j.errors && j.errors.length) ? ' Note: ' + j.errors[0] : '')
      : 'The scan did not finish.';
  } catch (err) {
    radarNote = 'Could not reach the scanner. Check your connection and try again.';
  }
  radarScanning = false;
  await loadRadar();
}

(function () {
  const wrap = document.getElementById('today-radar-wrap');
  if (!wrap) return;
  wrap.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'scan') { radarScanNow(); return; }
    if (act === 'open' || act === 'open-email') return; // plain link
    const row = btn.closest('.radar-row');
    const p = row && radarPosts.find((x) => String(x.id) === row.dataset.id);
    if (!p) return;
    if (act === 'copy') {
      try { await navigator.clipboard.writeText(radarDraftReply(p)); btn.textContent = 'Copied'; } catch (err) { prompt('Copy this reply:', radarDraftReply(p)); }
    } else if (act === 'add') {
      try {
        await window.api.leads.create({ name: 'Radar: ' + String(p.title || 'post').slice(0, 60), source: 'Lead radar', notes: (p.url || '') + (p.source_email_url ? '\nSource email: ' + p.source_email_url : '') + '\n\n' + String(p.snippet || '').slice(0, 500), status: 'new' });
        if (typeof loadLeads === 'function') loadLeads();
        btn.textContent = 'Added';
        setRadarStatus(p.id, 'added');
      } catch (err) {
        alert('Could not add the lead: ' + (err && err.message ? err.message : err));
      }
    } else if (act === 'dismiss') {
      setRadarStatus(p.id, 'dismissed');
    }
  });
  setTimeout(loadRadar, 2500);
  setInterval(loadRadar, 300000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadRadar(); });
  const nav = document.querySelector('.nav-item[data-view="today"]');
  if (nav) nav.addEventListener('click', loadRadar);
  const refresh = document.getElementById('btn-today-refresh');
  if (refresh) refresh.addEventListener('click', loadRadar);
})();

/* RADAR-BROWSER-PATCH: scan Reddit from this phone (Reddit blocks servers, not phones) */
(function () {
  const SERVICE = ['sprinkler', 'irrigation', 'backflow', 'blowout', 'blow out', 'winteriz', 'xeriscap', 'drip line', 'drip system', 'landscap', 'lawn care', 'lawn service', 'yard work', 'yard cleanup', 'yard clean up', 'mulch', 'sod ', 'turf', 'retaining wall', 'sprinkler head', 'rain bird', 'hunter irrigation'];
  const INTENT = ['looking for', 'recommend', 'anyone know', 'anybody know', 'who do you', 'who should', 'who can', 'need a ', 'need someone', 'need to hire', 'can anyone', 'can somebody', 'suggest', 'reliable', 'quote', 'estimate', 'how much', 'price', 'hire', 'contractor', 'does anyone', 'any good', 'good company', 'trustworthy', 'help with', 'who does'];
  const NOT_LEAD = ['we are hiring', "we're hiring", 'now hiring', 'job opening', 'for sale', 'free to a good home', 'my company', 'our company offers', 'we offer', 'giveaway', 'sign up for'];
  const AREA = ['spokane', 'liberty lake', 'cheney', 'mead', 'colbert', 'airway heights', 'south hill', 'north spokane', 'valley', 'medical lake', 'deer park', 'nine mile', 'otis orchards', 'greenacres', 'millwood'];
  const SUBS = ['Spokane', 'SpokaneValley', 'InlandNorthwest'];
  const Q = 'sprinkler OR irrigation OR backflow OR blowout OR xeriscape OR landscaper OR "lawn care" OR "yard work"';

  function score(title, body, needArea) {
    const text = (title + ' ' + body).toLowerCase();
    if (NOT_LEAD.some((w) => text.includes(w))) return { score: 0, why: '' };
    const svc = SERVICE.filter((w) => text.includes(w));
    const intent = INTENT.filter((w) => text.includes(w));
    const area = AREA.some((w) => text.includes(w));
    if (!svc.length || !intent.length) return { score: 0, why: '' };
    if (needArea && !area) return { score: 0, why: '' };
    return { score: Math.min(10, svc.length * 2 + intent.length * 2 + (area ? 1 : 0)), why: 'mentions ' + svc.slice(0, 3).map((s) => s.trim()).join(', ') + '; asks with "' + intent[0].trim() + '"' };
  }

  async function scanReddit() {
    const cutoff = Date.now() - 21 * 86400000;
    const urls = SUBS.map((s) => ({ label: 'r/' + s, needArea: false, url: 'https://www.reddit.com/r/' + s + '/search.json?q=' + encodeURIComponent(Q) + '&restrict_sr=1&sort=new&t=month&limit=25' }));
    urls.push({ label: 'all of Reddit', needArea: true, url: 'https://www.reddit.com/search.json?q=' + encodeURIComponent('spokane (sprinkler OR irrigation OR backflow OR xeriscape OR landscaper)') + '&sort=new&t=month&limit=25' });
    const found = new Map();
    const status = [];
    for (const u of urls) {
      try {
        const res = await fetch(u.url);
        status.push(u.label + ': ' + res.status);
        if (!res.ok) continue;
        const j = await res.json();
        ((j.data && j.data.children) || []).forEach((c) => {
          const d = c.data || {};
          if (!d.permalink || !d.title) return;
          const ms = Number(d.created_utc || 0) * 1000;
          if (ms && ms < cutoff) return;
          const url = 'https://www.reddit.com' + d.permalink;
          if (found.has(url)) return;
          const s = score(String(d.title), String(d.selftext || ''), u.needArea);
          if (s.score >= 4) found.set(url, { source: 'Reddit r/' + (d.subreddit || ''), url, title: String(d.title).slice(0, 300), snippet: String(d.selftext || '').slice(0, 600), posted_at: ms ? new Date(ms).toISOString() : null, score: s.score, why: s.why, status: 'new' });
        });
      } catch (err) {
        status.push(u.label + ': blocked');
      }
    }
    let added = 0;
    const list = Array.from(found.values());
    if (list.length) {
      const ex = await sb.from('radar_posts').select('url').in('url', list.map((p) => p.url));
      if (ex.error) throw new Error(ex.error.message);
      const have = new Set((ex.data || []).map((r) => r.url));
      const fresh = list.filter((p) => !have.has(p.url)).sort((a, b) => b.score - a.score).slice(0, 15);
      if (fresh.length) {
        const ins = await sb.from('radar_posts').insert(fresh);
        if (ins.error) throw new Error(ins.error.message);
        added = fresh.length;
      }
    }
    return { added, status };
  }

  radarScanNow = async function () {
    radarScanning = true;
    radarNote = '';
    renderRadar();
    try {
      const r = await scanReddit();
      radarNote = 'Reddit scan done: ' + r.added + ' new possible lead' + (r.added === 1 ? '' : 's') + ' (' + r.status.join(', ') + ').';
      try { localStorage.setItem('radar_last_scan', String(Date.now())); } catch (e) { /* optional */ }
    } catch (err) {
      radarNote = 'Scan problem: ' + (err && err.message ? err.message : err);
    }
    radarScanning = false;
    await loadRadar();
  };

  // Quietly scan when the app opens, at most once every 12 hours.
  setTimeout(() => {
    let last = 0;
    try { last = Number(localStorage.getItem('radar_last_scan') || 0); } catch (e) { /* optional */ }
    if (Date.now() - last > 12 * 3600 * 1000) radarScanNow();
  }, 6000);
})();

/* RADAR-DETAIL-PATCH: show a clean headline plus the whole description */
function radarParts(p) {
  const title = String(p.title || '').trim();
  const text = String(p.snippet || '').trim();
  // Posts that have their own real title (Reddit, etc.): title on top, full text below.
  if (!text) return { headline: title || 'Post', body: '' };
  if (title && !text.startsWith(title.slice(0, 40))) return { headline: title, body: text };
  // Alerts / emails: the text IS the message. Split at " - " if there is one, else at a word boundary.
  const dash = text.search(/\s[\u2014-]\s/);
  if (dash > 0 && dash <= 140) return { headline: text.slice(0, dash).trim(), body: text.slice(dash).replace(/^\s[\u2014-]\s/, '').trim() };
  if (text.length <= 100) return { headline: text, body: '' };
  const cut = text.lastIndexOf(' ', 90);
  const at = cut > 40 ? cut : 90;
  return { headline: text.slice(0, at).trim() + '...', body: text.slice(at).trim() };
}
function radarDetailHtml(p) {
  const body = radarParts(p).body;
  return body ? `<div class="missed-body radar-body">${escapeHtml(body)}</div>` : '';
}

/* CHECKNOW-PATCH: "Check now" asks the server to queue anything new right away */
(function () {
  const URL_QUEUE = 'https://tudyqzbmlfkgcdfjdhej.supabase.co/functions/v1/scheduled-tasks?only=queue&manual=1';
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('#btn-outbox-checknow');
    if (!btn) return;
    const msg = document.getElementById('outbox-message');
    const original = btn.textContent;
    btn.disabled = true; btn.textContent = 'Checking...';
    try {
      const res = await fetch(URL_QUEUE);
      const j = await res.json();
      if (!j.ok) throw new Error('The check did not finish.');
      if (typeof loadOutbox === 'function') await loadOutbox();
      if (typeof loadInvoices === 'function') loadInvoices();
      if (msg) {
        const n = (j.queue && j.queue.queuedNow) || 0;
        msg.hidden = false;
        msg.textContent = n ? 'Checked: ' + n + ' new request' + (n === 1 ? '' : 's') + ' added below.' : 'Checked: nothing new to add right now.' + ((j.errors && j.errors.length) ? ' Note: ' + j.errors[0] : '');
      }
    } catch (err) {
      if (msg) { msg.hidden = false; msg.textContent = 'Could not check right now. Check your connection and try again.'; }
    }
    btn.disabled = false; btn.textContent = original;
  });
})();

/* TEXT-MODE-PATCH: Settings card */
(function () {
  const view = document.getElementById('view-settings');
  if (!view || document.getElementById('text-mode-card')) return;
  const host = view.querySelector('.settings-card');
  if (!host) return;
  let mode = 'sms';
  try { mode = localStorage.getItem('eh_text_mode') || 'sms'; } catch (e) { /* optional */ }
  const card = document.createElement('div');
  card.className = 'table-wrap settings-card'; card.id = 'text-mode-card'; card.style.marginBottom = '16px';
  card.innerHTML = '<div class="drawer-body" style="padding:24px;"><label>When I tap "Copy for text" on my phone' +
    '<select id="text-mode-select">' +
    '<option value="sms">Open my default texting app</option>' +
    '<option value="share">Open the Share menu (pick Two Lines from the list)</option>' +
    '<option value="copy">Just copy the message (I will open Two Lines and paste)</option>' +
    '<option value="twolines">Send it automatically from my work line (Two Lines)</option>' +
    '</select></label><p class="empty-sub">Saved on this device only, so set it on your phone and your computer. With "Send it automatically", the text goes out from your Pixel\'s work number within about a minute, even when you tap it on the computer.</p></div>';
  host.parentNode.insertBefore(card, host);
  const sel = document.getElementById('text-mode-select'); sel.value = mode;
  sel.addEventListener('change', () => { try { localStorage.setItem('eh_text_mode', sel.value); } catch (e) { /* optional */ } });
})();


/* ===================== TWO-LINES-SYNC ===================== */
// Texts queued here are sent by the Two Lines app from the work SIM, and
// every work-line text/call Two Lines sees is logged back to the customer.

async function queueTwoLinesText(phone, text) {
  const digits = (phone || '').replace(/\D/g, '').slice(-10);
  const match = (typeof customers !== 'undefined' ? customers : []).find((c) => (c.phone || '').replace(/\D/g, '').slice(-10) === digits);
  try {
    await window.api.twoLines.queue(phone, text, match ? match.id : null);
    alert('Queued. Two Lines will send it from your work number within about a minute.' +
      '\n\n(Check Settings -> Two Lines if it does not go out.)');
  } catch (err) {
    try { navigator.clipboard.writeText(text); } catch (e) { /* optional */ }
    alert('Could not queue the text (' + (err && err.message ? err.message : err) + ').\n\n' +
      'The message is copied so you can paste it into Two Lines yourself. ' +
      'If this keeps happening, run add_two_lines_sync.sql in Supabase.');
  }
}

const COMMS_KIND = { sms: 'Text', call: 'Call', missed_call: 'Missed call' };

async function renderCommsHistory(who) {
  const form = document.getElementById('customer-form');
  if (!form) return;
  let wrap = document.getElementById('comms-history');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'comms-history';
    const anchor = form.querySelector('.drawer-actions');
    form.insertBefore(wrap, anchor);
  }
  if (!who) { wrap.hidden = true; wrap.innerHTML = ''; return; }
  wrap.hidden = false;
  wrap.innerHTML = '<div class="drawer-section-label">Work-line texts &amp; calls</div><p class="empty-sub">Loading...</p>';
  let rows = [];
  try { rows = await window.api.twoLines.history(who); } catch (err) {
    wrap.innerHTML = '<div class="drawer-section-label">Work-line texts &amp; calls</div><p class="empty-sub">Not set up yet (run add_two_lines_sync.sql).</p>';
    return;
  }
  const items = rows.map((r) => {
    const when = new Date(r.occurred_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const arrow = r.direction === 'out' ? '&rarr; Sent' : '&larr; Received';
    const label = r.kind === 'sms' ? arrow : (r.kind === 'missed_call' ? 'Missed call' : (r.direction === 'out' ? 'Outgoing call' : 'Incoming call'));
    const dur = r.kind === 'call' && r.duration_sec ? ' &middot; ' + Math.max(1, Math.round(r.duration_sec / 60)) + ' min' : '';
    return '<div class="comms-row comms-' + r.direction + '">' +
      '<div class="comms-meta">' + label + dur + ' &middot; ' + escapeHtml(when) + '</div>' +
      (r.body ? '<div class="comms-body">' + escapeHtml(r.body) + '</div>' : '') + '</div>';
  }).join('');
  wrap.innerHTML = '<div class="drawer-section-label">Work-line texts &amp; calls</div>' +
    (items ? '<div class="comms-list">' + items + '</div>' : '<p class="empty-sub">Nothing logged from Two Lines yet.</p>');
}

/* Settings -> Two Lines card: new-lead toggle and the send queue.
   (The missed-call auto-reply and text menu are set in Two Lines itself.) */
(function () {
  const view = document.getElementById('view-settings');
  if (!view || document.getElementById('two-lines-card')) return;
  const host = document.getElementById('text-mode-card') || view.querySelector('.settings-card');
  if (!host) return;
  const card = document.createElement('div');
  card.className = 'table-wrap settings-card'; card.id = 'two-lines-card'; card.style.marginBottom = '16px';
  card.innerHTML = '<div class="drawer-body" style="padding:24px;">' +
    '<div class="drawer-section-label" style="margin-top:0;">Two Lines (work SIM)</div>' +
    '<p class="empty-sub">Work-line texts and calls show on each customer. Texts you send with "Copy for text" go out from your work number when Settings -> Texting is set to "Send it automatically". The missed-call auto-reply and text menu are set in Two Lines itself.</p>' +
    '<label style="flex-direction:row; align-items:center; gap:8px;"><input type="checkbox" id="tl-new-leads" style="width:auto;" /> Make a new Lead when an unknown number texts or calls the work line</label>' +
    '<div style="display:flex; gap:8px; margin:8px 0 16px;"><button type="button" class="btn btn-primary btn-small" id="tl-save">Save</button><span class="empty-sub" id="tl-save-msg"></span></div>' +
    '<div class="drawer-section-label">Waiting to send</div><div id="tl-queue"><p class="empty-sub">Loading...</p></div>' +
    '<button type="button" class="btn btn-ghost btn-small" id="tl-refresh">Refresh</button>' +
    '</div>';
  host.parentNode.insertBefore(card, host.nextSibling);

  async function loadSettings() {
    try {
      const s = await window.api.settings.get();
      document.getElementById('tl-new-leads').checked = String(s.two_lines_new_leads ?? 'true') === 'true';
    } catch (e) { /* optional */ }
  }

  async function loadQueue() {
    const el = document.getElementById('tl-queue');
    let rows = [];
    try { rows = await window.api.twoLines.listQueue(); } catch (err) {
      el.innerHTML = '<p class="empty-sub">Not set up yet. Run add_two_lines_sync.sql in Supabase (SQL Editor), then tap Refresh.</p>';
      return;
    }
    if (!rows.length) { el.innerHTML = '<p class="empty-sub">Nothing waiting. Everything has gone out.</p>'; return; }
    el.innerHTML = rows.map((r) => {
      const ageMin = Math.round((Date.now() - new Date(r.created_at).getTime()) / 60000);
      const status = r.status === 'failed' ? 'Failed: ' + escapeHtml(r.error || '') : (r.status === 'sending' ? 'Sending...' : 'Waiting for Two Lines (' + ageMin + ' min)');
      return '<div class="comms-row" data-id="' + r.id + '"><div class="comms-meta">To ' + escapeHtml(r.to_phone) + ' &middot; ' + status + '</div>' +
        '<div class="comms-body">' + escapeHtml(r.body) + '</div>' +
        '<div style="display:flex; gap:8px; margin-top:6px;">' +
        (r.status === 'failed' ? '<button type="button" class="btn btn-ghost btn-small" data-tl="retry">Retry</button>' : '') +
        '<button type="button" class="btn btn-ghost btn-small" data-tl="cancel">Cancel</button></div></div>';
    }).join('');
    if (rows.some((r) => r.status === 'pending' && Date.now() - new Date(r.created_at).getTime() > 5 * 60000)) {
      el.insertAdjacentHTML('afterbegin', '<p class="empty-sub" style="color:#f0b429;">Texts have been waiting 5+ minutes. Is your Pixel on, online, and is Two Lines\' sync turned on?</p>');
    }
  }

  card.addEventListener('click', async (e) => {
    if (e.target.id === 'tl-refresh') { loadQueue(); return; }
    if (e.target.id === 'tl-save') {
      const msg = document.getElementById('tl-save-msg');
      try {
        await window.api.settings.set('two_lines_new_leads', document.getElementById('tl-new-leads').checked ? 'true' : 'false');
        msg.textContent = 'Saved.';
      } catch (err) { msg.textContent = 'Could not save: ' + (err && err.message ? err.message : err); }
      return;
    }
    const btn = e.target.closest('[data-tl]');
    if (!btn) return;
    const id = Number(btn.closest('[data-id]').dataset.id);
    try {
      if (btn.dataset.tl === 'retry') await window.api.twoLines.retry(id);
      if (btn.dataset.tl === 'cancel') await window.api.twoLines.cancel(id);
    } catch (err) { alert(err && err.message ? err.message : err); }
    loadQueue();
  });

  loadSettings();
  loadQueue();
})();
