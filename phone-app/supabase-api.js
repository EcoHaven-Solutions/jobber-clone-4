// This file makes the phone app talk directly to Supabase instead of a
// desktop app. It implements the exact same window.api.* methods the rest
// of the app (app.js) already calls, so nothing else needed to change.

const SUPABASE_URL = 'https://tudyqzbmlfkgcdfjdhej.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InR1ZHlxemJtbGZrZ2NkZmpkaGVqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUwNTMwMDUsImV4cCI6MjEwMDYyOTAwNX0.DH6-qu8JtqH5XRIZsbPB8vzDNReiFbFsJ0Zx78JPXDU';

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ---- Auth gate: bounce to login if not signed in ----
(async function requireAuth() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) {
    window.location.href = 'login.html';
  }
})();

function unwrap({ data, error }) {
  if (error) {
    const parts = [error.message, error.details, error.hint, error.code].filter(Boolean);
    throw new Error(parts.join(' | '));
  }
  return data;
}

// ---- Estimates/invoices need their computed subtotal/total, same as the
// desktop app's SQL did. We calculate it client-side here instead. ----
async function withTotals(table, itemsTable, fkColumn, rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  for (const row of list) {
    if (!row) continue;
    const items = unwrap(await sb.from(itemsTable).select('*').eq(fkColumn, row.id).order('sort_order'));
    const subtotal = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
    row.subtotal = subtotal;
    row.total = subtotal * (1 + (row.tax_rate || 0) / 100);
    if (!Array.isArray(rows)) row.items = items;
  }
  return rows;
}

async function saveItems(itemsTable, fkColumn, parentId, items) {
  await sb.from(itemsTable).delete().eq(fkColumn, parentId);
  const rows = (items || [])
    .filter((i) => i.description || Number(i.unit_price))
    .map((i, index) => ({
      [fkColumn]: parentId,
      description: i.description || 'Item',
      quantity: Number(i.quantity) || 1,
      unit_price: Number(i.unit_price) || 0,
      sort_order: index,
      notes: i.notes || null,
    }));
  if (rows.length) await sb.from(itemsTable).insert(rows);
}

async function generateDocNumber(table) {
  const existing = unwrap(await sb.from(table).select('number'));
  const taken = new Set(existing.map((r) => r.number).filter(Boolean));
  let digits = 4;
  while (true) {
    const candidate = String(Math.floor(Math.random() * 9 * 10 ** (digits - 1)) + 10 ** (digits - 1));
    if (!taken.has(candidate)) return candidate;
  }
}

async function invokeFunction(name, body) {
  const { data, error } = await sb.functions.invoke(name, { body });
  if (error) {
    // error.message alone is just a generic "non-2xx status" -- the actual
    // reason is in the function's own response body, so read that instead.
    if (error.context && typeof error.context.json === 'function') {
      try {
        const errBody = await error.context.json();
        return { ok: false, error: errBody.error || error.message };
      } catch (e) {
        // response wasn't JSON -- fall through to the generic message
      }
    }
    return { ok: false, error: error.message };
  }
  return data;
}

function toIntOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}
function toNumOrDefault(v, def = 0) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isNaN(n) ? def : n;
}
function toBoolInt(v) {
  return v === 'on' || v === true || v === 1 || v === '1' ? 1 : 0;
}
function toNullableText(v) {
  return v === undefined || v === '' ? null : v;
}

function cleanCustomer(c) {
  return {
    ...c,
    zone_count: toIntOrNull(c.zone_count),
    exclude_from_mass_comms: toBoolInt(c.exclude_from_mass_comms),
    email: toNullableText(c.email),
    phone: toNullableText(c.phone),
    address: toNullableText(c.address),
    city: toNullableText(c.city),
    state: toNullableText(c.state),
    zip: toNullableText(c.zip),
    notes: toNullableText(c.notes),
    controller_brand: toNullableText(c.controller_brand),
    backflow_due_date: toNullableText(c.backflow_due_date),
    system_notes: toNullableText(c.system_notes),
  };
}

function cleanJob(j) {
  return {
    ...j,
    customer_id: toIntOrNull(j.customer_id),
    scheduled_date: toNullableText(j.scheduled_date),
    scheduled_time: toNullableText(j.scheduled_time),
    scheduled_time_end: toNullableText(j.scheduled_time_end),
    description: toNullableText(j.description),
  };
}

function cleanQuoteOrInvoice(o) {
  const cleaned = {
    ...o,
    customer_id: toIntOrNull(o.customer_id),
    tax_rate: toNumOrDefault(o.tax_rate, 0),
    notes: toNullableText(o.notes),
  };
  // due_date only exists on invoices, not quotes -- and job_id should never
  // get silently overwritten to null just because a form didn't include it.
  if ('due_date' in o) cleaned.due_date = toNullableText(o.due_date);
  if ('job_id' in o) cleaned.job_id = toIntOrNull(o.job_id);
  if ('next_invoice_date' in o) cleaned.next_invoice_date = toNullableText(o.next_invoice_date);
  return cleaned;
}

function cleanExpense(e) {
  return {
    ...e,
    amount: toNumOrDefault(e.amount, 0),
    notes: toNullableText(e.notes),
    job_id: 'job_id' in e ? toIntOrNull(e.job_id) : undefined,
  };
}

function cleanLead(l) {
  return {
    ...l,
    phone: toNullableText(l.phone),
    email: toNullableText(l.email),
    source: toNullableText(l.source),
    notes: toNullableText(l.notes),
  };
}

function cleanDesign(d) {
  return {
    ...d,
    customer_id: 'customer_id' in d ? toIntOrNull(d.customer_id) : undefined,
    job_id: 'job_id' in d ? toIntOrNull(d.job_id) : undefined,
    name: d.name && d.name.trim() ? d.name.trim() : 'Untitled design',
    notes: toNullableText(d.notes),
    scale_px_per_ft: toNumOrDefault(d.scale_px_per_ft, 10),
  };
}

function cleanMileage(m) {
  return {
    ...m,
    miles: toNumOrDefault(m.miles, 0),
    purpose: toNullableText(m.purpose),
    job_id: 'job_id' in m ? toIntOrNull(m.job_id) : undefined,
    employee_id: 'employee_id' in m ? toIntOrNull(m.employee_id) : undefined,
  };
}

function cleanEmployee(e) {
  return {
    ...e,
    phone: toNullableText(e.phone),
    email: toNullableText(e.email),
    active: toBoolInt(e.active),
  };
}

// Uploads a base64 data URL (from a file input) to Supabase Storage, and
// returns the public URL to store/display. Used for job photos and expense
// receipts alike.
async function uploadToStorage(base64DataUrl, folder) {
  const match = /^data:(.+);base64,(.+)$/.exec(base64DataUrl || '');
  if (!match) throw new Error('Invalid image data.');
  const [, mimeType, base64] = match;
  const ext = mimeType.split('/')[1] || 'jpg';
  const path = `${folder}/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;

  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const { error } = await sb.storage.from('attachments').upload(path, bytes, { contentType: mimeType });
  if (error) throw new Error(error.message);

  return sb.storage.from('attachments').getPublicUrl(path).data.publicUrl;
}

async function deleteFromStorage(url) {
  if (!url) return;
  const marker = '/attachments/';
  const idx = url.indexOf(marker);
  if (idx === -1) return;
  const path = url.slice(idx + marker.length);
  await sb.storage.from('attachments').remove([path]);
}

// QUOTE-ATTACH-PATCH: upload any file (PDF, Word, photo...) as-is, keeping its name in the path.
async function uploadFileToStorage(file, folder) {
  const safeName = (file.name || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80);
  const path = `${folder}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`;
  const { error } = await sb.storage.from('attachments').upload(path, file, {
    contentType: file.type || 'application/octet-stream',
  });
  if (error) throw new Error(error.message);
  return sb.storage.from('attachments').getPublicUrl(path).data.publicUrl;
}

async function callLeadGenerator(body) {
  const { data, error } = await sb.functions.invoke('lead-generator', { body });
  if (error) {
    const details = await error.context?.json?.().catch(() => null);
    throw new Error(details?.error || error.message);
  }
  return data;
}

window.api = {
  leadGenerator: (body) => callLeadGenerator(body),

  isElectron: false,

  customers: {
    list: async () => unwrap(await sb.from('customers').select('*').order('name')),
    create: async (c) => unwrap(await sb.from('customers').insert(cleanCustomer(c)).select().single()),
    update: async (id, updates) => unwrap(await sb.from('customers').update(cleanCustomer(updates)).eq('id', id).select().single()),
    delete: async (id) => { await sb.from('customers').delete().eq('id', id); return { id }; },
    bulkImport: async (rows) => {
      const valid = rows.filter((r) => r.name && r.name.trim());
      const existing = unwrap(await sb.from('customers').select('*'));

      const normalizePhone = (p) => (p || '').replace(/\D/g, '');
      const byPhone = new Map(existing.filter((c) => c.phone).map((c) => [normalizePhone(c.phone), c]));
      const byName = new Map(existing.map((c) => [c.name.trim().toLowerCase(), c]));

      let createdCount = 0;
      let updatedCount = 0;

      for (const row of valid) {
        const phoneKey = normalizePhone(row.phone);
        const nameKey = (row.name || '').trim().toLowerCase();
        const match = (phoneKey && byPhone.get(phoneKey)) || byName.get(nameKey);

        // Only overwrite a field if the imported row actually has a value --
        // an empty cell in the spreadsheet shouldn't blank out existing data.
        const merged = {};
        for (const key of Object.keys(cleanCustomer(row))) {
          if (row[key] !== undefined && row[key] !== '') merged[key] = row[key];
        }

        if (match) {
          await sb.from('customers').update(cleanCustomer({ ...match, ...merged })).eq('id', match.id);
          updatedCount += 1;
        } else {
          const created = unwrap(await sb.from('customers').insert(cleanCustomer(row)).select().single());
          byPhone.set(normalizePhone(created.phone), created);
          byName.set(created.name.trim().toLowerCase(), created);
          createdCount += 1;
        }
      }

      return { created: new Array(createdCount), updatedCount, skippedCount: rows.length - valid.length };
    },
  },

  jobs: {
    list: async () => mapJobRows(unwrap(await sb.from('jobs').select('*, customers(name, phone)').order('scheduled_date', { nullsFirst: false }))),
    listByCustomer: async (customerId) => mapJobRows(unwrap(await sb.from('jobs').select('*, customers(name, phone)').eq('customer_id', customerId))),
    create: async (job) => {
      const created = mapJobRows([unwrap(await sb.from('jobs').insert(cleanJob(stripItems(job))).select('*, customers(name, phone)').single())])[0];
      if (job.items) await saveItems('job_items', 'job_id', created.id, job.items);
      return created;
    },
    update: async (id, updates) => {
      const updated = mapJobRows([unwrap(await sb.from('jobs').update(cleanJob(stripItems(updates))).eq('id', id).select('*, customers(name, phone)').single())])[0];
      if (updates.items) await saveItems('job_items', 'job_id', id, updates.items);
      return updated;
    },
    getItems: async (jobId) => unwrap(await sb.from('job_items').select('*').eq('job_id', jobId).order('sort_order')),
    get: async (id) => {
      const row = mapJobRows([unwrap(await sb.from('jobs').select('*, customers(name, phone)').eq('id', id).single())])[0];
      row.items = unwrap(await sb.from('job_items').select('*').eq('job_id', id).order('sort_order'));
      return row;
    },
    delete: async (id) => { await sb.from('jobs').delete().eq('id', id); return { id }; },
    saveSignature: async (jobId, dataUrl) => {
      const url = await uploadToStorage(dataUrl, `signatures/${jobId}`);
      return mapJobRows([
        unwrap(await sb.from('jobs').update({ signature_url: url, signed_at: new Date().toISOString() }).eq('id', jobId).select('*, customers(name, phone)').single()),
      ])[0];
    },
    bulkCreate: async (customerIds, template) => {
      const rows = customerIds.map((customer_id) => ({ ...template, customer_id }));
      return unwrap(await sb.from('jobs').insert(rows).select());
    },
    createNextOccurrence: async (jobId) => {
      const job = unwrap(await sb.from('jobs').select('*').eq('id', jobId).single());
      if (!job.scheduled_date || job.repeat_interval === 'none') throw new Error('This job has no repeat interval set.');
      const next = new Date(`${job.scheduled_date}T00:00:00`);
      if (job.repeat_interval === 'yearly') next.setFullYear(next.getFullYear() + 1);
      else if (job.repeat_interval === 'half_yearly') next.setMonth(next.getMonth() + 6);
      else if (job.repeat_interval === 'monthly') next.setMonth(next.getMonth() + 1);
      return unwrap(
        await sb
          .from('jobs')
          .insert({
            customer_id: job.customer_id,
            title: job.title,
            description: job.description,
            status: 'scheduled',
            scheduled_date: next.toISOString().slice(0, 10),
            scheduled_time: job.scheduled_time,
            repeat_interval: job.repeat_interval,
          })
          .select()
          .single()
      );
    },
  },

  jobPhotos: {
    list: async (jobId) => unwrap(await sb.from('job_photos').select('*').eq('job_id', jobId).order('created_at')),
    add: async (jobId, type, base64Data) => {
      const url = await uploadToStorage(base64Data, `jobs/${jobId}`);
      await sb.from('job_photos').insert({ job_id: jobId, type: type || 'before', filename: url });
      return unwrap(await sb.from('job_photos').select('*').eq('job_id', jobId).order('created_at'));
    },
    delete: async (id, jobId) => {
      const row = unwrap(await sb.from('job_photos').select('*').eq('id', id).single());
      await deleteFromStorage(row.filename);
      await sb.from('job_photos').delete().eq('id', id);
      return unwrap(await sb.from('job_photos').select('*').eq('job_id', jobId).order('created_at'));
    },
  },

  invoicePhotos: {
    list: async (invoiceId) => unwrap(await sb.from('invoice_photos').select('*').eq('invoice_id', invoiceId).order('created_at')),
    add: async (invoiceId, base64Data) => {
      const url = await uploadToStorage(base64Data, `invoices/${invoiceId}`);
      await sb.from('invoice_photos').insert({ invoice_id: invoiceId, filename: url });
      return unwrap(await sb.from('invoice_photos').select('*').eq('invoice_id', invoiceId).order('created_at'));
    },
    delete: async (id, invoiceId) => {
      const row = unwrap(await sb.from('invoice_photos').select('*').eq('id', id).single());
      await deleteFromStorage(row.filename);
      await sb.from('invoice_photos').delete().eq('id', id);
      return unwrap(await sb.from('invoice_photos').select('*').eq('invoice_id', invoiceId).order('created_at'));
    },
  },

  quoteAttachments: {
    list: async (quoteId) => unwrap(await sb.from('quote_attachments').select('*').eq('quote_id', quoteId).order('created_at')),
    add: async (quoteId, file) => {
      const url = await uploadFileToStorage(file, `quote-attachments/${quoteId}`);
      const { error } = await sb.from('quote_attachments').insert({ quote_id: quoteId, file_url: url, name: file.name || 'Attachment', size_bytes: file.size || null });
      if (error) {
        await deleteFromStorage(url); // don't leave an orphan file behind
        throw new Error(error.message);
      }
      return unwrap(await sb.from('quote_attachments').select('*').eq('quote_id', quoteId).order('created_at'));
    },
    delete: async (id, quoteId) => {
      const row = unwrap(await sb.from('quote_attachments').select('*').eq('id', id).single());
      await deleteFromStorage(row.file_url);
      await sb.from('quote_attachments').delete().eq('id', id);
      return unwrap(await sb.from('quote_attachments').select('*').eq('quote_id', quoteId).order('created_at'));
    },
  },

  // OUTBOX-PATCH: automatic emails wait in email_outbox until approved.
  outbox: {
    listPending: async () => unwrap(await sb.from('email_outbox').select('*').eq('status', 'pending').order('created_at')),
    listRecent: async () =>
      unwrap(await sb.from('email_outbox').select('id, created_at, kind, to_email, to_name, subject, status, decided_at').neq('status', 'pending').order('decided_at', { ascending: false }).limit(15)),
    send: (id) => invokeFunction('send-notifications', { type: 'outbox-send', id }),
    discard: async (id) => {
      const { error } = await sb.from('email_outbox').update({ status: 'discarded', decided_at: new Date().toISOString() }).eq('id', id);
      if (error) throw new Error(error.message);
    },
    // Customer told you yes/no in person: set the estimate's status and drop any waiting emails for it.
    markQuote: async (quoteId, status) => {
      const r1 = await sb.from('quotes').update({ status }).eq('id', quoteId);
      if (r1.error) throw new Error(r1.error.message);
      const r2 = await sb.from('email_outbox').update({ status: 'discarded', decided_at: new Date().toISOString() }).eq('quote_id', quoteId).eq('status', 'pending');
      if (r2.error) throw new Error(r2.error.message);
    },
  },

  // AUTOPAY-PATCH: saved cards + automatic card charges (Stripe).
  autopay: {
    cardSetupLink: (customerId, email) => invokeFunction('send-notifications', { type: 'card-setup-link', id: customerId, email: !!email }),
    approveCharge: (outboxId) => invokeFunction('send-notifications', { type: 'autocharge-approve', id: outboxId }),
    removeCard: async (customerId) => {
      const { error } = await sb
        .from('customers')
        .update({ stripe_payment_method_id: null, card_brand: null, card_last4: null, autopay_authorized_at: null })
        .eq('id', customerId);
      if (error) throw new Error(error.message);
    },
  },

  quotes: {
    list: async () => withTotals('quotes', 'quote_items', 'quote_id', unwrap(await sb.from('quotes').select('*, customers(name)').order('created_at', { ascending: false })).map(mapCustomerName)),
    get: async (id) => {
      const row = unwrap(await sb.from('quotes').select('*, customers(name)').eq('id', id).single());
      mapCustomerName(row);
      await withTotals('quotes', 'quote_items', 'quote_id', row);
      return row;
    },
    create: async (quote) => {
      const number = await generateDocNumber('quotes');
      const row = unwrap(await sb.from('quotes').insert({ ...cleanQuoteOrInvoice(stripItems(quote)), number }).select().single());
      await saveItems('quote_items', 'quote_id', row.id, quote.items);
      return window.api.quotes.get(row.id);
    },
    update: async (id, updates) => {
      await sb.from('quotes').update(cleanQuoteOrInvoice(stripItems(updates))).eq('id', id);
      if (updates.items) await saveItems('quote_items', 'quote_id', id, updates.items);
      return window.api.quotes.get(id);
    },
    delete: async (id) => { await sb.from('quotes').delete().eq('id', id); return { id }; },
    convertToJob: async (id, jobDetails) => {
      const quote = await window.api.quotes.get(id);
      const job = unwrap(
        await sb
          .from('jobs')
          .insert({
            customer_id: quote.customer_id,
            title: quote.title,
            description: quote.notes || null,
            status: 'scheduled',
            scheduled_date: jobDetails?.scheduled_date || null,
            scheduled_time: jobDetails?.scheduled_time || null,
          })
          .select()
          .single()
      );
      if (quote.items?.length) await saveItems('job_items', 'job_id', job.id, quote.items);
      await sb.from('quotes').update({ status: 'approved', job_id: job.id }).eq('id', id);
      return job;
    },
  },

  invoices: {
    list: async () => withTotals('invoices', 'invoice_items', 'invoice_id', unwrap(await sb.from('invoices').select('*, customers(name), jobs(title)').order('created_at', { ascending: false })).map(mapInvoiceRow)),
    get: async (id) => {
      const row = unwrap(await sb.from('invoices').select('*, customers(name), jobs(title)').eq('id', id).single());
      mapInvoiceRow(row);
      await withTotals('invoices', 'invoice_items', 'invoice_id', row);
      return row;
    },
    create: async (invoice) => {
      const number = await generateDocNumber('invoices');
      const row = unwrap(await sb.from('invoices').insert({ ...cleanQuoteOrInvoice(stripItems(invoice)), number }).select().single());
      await saveItems('invoice_items', 'invoice_id', row.id, invoice.items);
      return window.api.invoices.get(row.id);
    },
    update: async (id, updates) => {
      await sb.from('invoices').update(cleanQuoteOrInvoice(stripItems(updates))).eq('id', id);
      if (updates.items) await saveItems('invoice_items', 'invoice_id', id, updates.items);
      return window.api.invoices.get(id);
    },
    delete: async (id) => { await sb.from('invoices').delete().eq('id', id); return { id }; },
  },

  expenses: {
    list: async () => unwrap(await sb.from('expenses').select('*').order('expense_date', { ascending: false })),
    listByYear: async (year) => unwrap(await sb.from('expenses').select('*').gte('expense_date', `${year}-01-01`).lte('expense_date', `${year}-12-31`)),
    create: async (expense) => {
      const receipt_filename = expense.receipt_data ? await uploadToStorage(expense.receipt_data, 'expenses') : null;
      return unwrap(await sb.from('expenses').insert({ ...cleanExpense(stripReceiptData(expense)), receipt_filename }).select().single());
    },
    update: async (id, updates) => {
      const existing = unwrap(await sb.from('expenses').select('*').eq('id', id).single());
      let receipt_filename = existing.receipt_filename;
      if (updates.receipt_data) {
        await deleteFromStorage(existing.receipt_filename);
        receipt_filename = await uploadToStorage(updates.receipt_data, 'expenses');
      } else if (updates.remove_receipt) {
        await deleteFromStorage(existing.receipt_filename);
        receipt_filename = null;
      }
      return unwrap(await sb.from('expenses').update({ ...cleanExpense(stripReceiptData(updates)), receipt_filename }).eq('id', id).select().single());
    },
    delete: async (id) => {
      const existing = unwrap(await sb.from('expenses').select('*').eq('id', id).single());
      await deleteFromStorage(existing.receipt_filename);
      await sb.from('expenses').delete().eq('id', id);
      return { id };
    },
  },

  mileage: {
    list: async () => unwrap(await sb.from('mileage_log').select('*').order('trip_date', { ascending: false })),
    listByYear: async (year) => unwrap(await sb.from('mileage_log').select('*').gte('trip_date', `${year}-01-01`).lte('trip_date', `${year}-12-31`)),
    create: async (trip) => unwrap(await sb.from('mileage_log').insert(cleanMileage(trip)).select().single()),
    update: async (id, updates) => unwrap(await sb.from('mileage_log').update(cleanMileage(updates)).eq('id', id).select().single()),
    delete: async (id) => { await sb.from('mileage_log').delete().eq('id', id); return { id }; },
  },

  employees: {
    list: async () => unwrap(await sb.from('employees').select('*').order('name')),
    create: async (e) => unwrap(await sb.from('employees').insert(cleanEmployee(e)).select().single()),
    update: async (id, updates) => unwrap(await sb.from('employees').update(cleanEmployee(updates)).eq('id', id).select().single()),
    delete: async (id) => { await sb.from('employees').delete().eq('id', id); return { id }; },
  },

  // LEAD-PHOTOS-PATCH: photos customers attach on the public estimate form.
  leadPhotos: {
    list: async (leadId) => unwrap(await sb.from('lead_photos').select('*').eq('lead_id', leadId).order('created_at')),
    delete: async (id) => {
      const row = unwrap(await sb.from('lead_photos').select('*').eq('id', id).single());
      await deleteFromStorage(row.file_url);
      await sb.from('lead_photos').delete().eq('id', id);
    },
  },

  leadGenerator: (body) => callLeadGenerator(body),
  leads: {
    list: async () => unwrap(await sb.from('leads').select('*').order('created_at', { ascending: false })),
    create: async (l) => unwrap(await sb.from('leads').insert(cleanLead(l)).select().single()),
    update: async (id, updates) => unwrap(await sb.from('leads').update(cleanLead(updates)).eq('id', id).select().single()),
    delete: async (id) => { await sb.from('leads').delete().eq('id', id); return { id }; },
    // Any real Estimate the public quote form created for this Lead
    // (quotes.lead_id) -- most recent first. Used to show a "linked
    // estimate" readout on the Lead detail screen.
    getQuotes: async (id) => unwrap(await sb.from('quotes').select('*').eq('lead_id', id).order('created_at', { ascending: false })),
    convertToCustomer: async (id) => {
      const lead = unwrap(await sb.from('leads').select('*').eq('id', id).single());
      const customer = unwrap(await sb.from('customers').insert({ name: lead.name, phone: lead.phone, email: lead.email, address: lead.address, notes: lead.notes }).select().single());
      // Any Estimate the website created for this Lead now belongs to the
      // new Customer too, so it shows up normally under them going forward.
      await sb.from('quotes').update({ customer_id: customer.id }).eq('lead_id', id);
      await sb.from('leads').update({ status: 'converted', converted_customer_id: customer.id }).eq('id', id);
      const { error: referralLinkError } = await sb.from('referrals').update({ referred_customer_id: customer.id }).eq('referred_lead_id', id);
      if (referralLinkError) throw referralLinkError;
      return customer;
    },
  },

  referrals: {
    list: async () => unwrap(await sb.from('referrals').select('*').order('created_at', { ascending: false })),
    update: async (id, updates) => unwrap(await sb.from('referrals').update(updates).eq('id', id).select().single()),
  },

  designs: {
    list: async () => unwrap(await sb.from('design_projects').select('*, customers(name), jobs(title)').order('updated_at', { ascending: false })),
    listByCustomer: async (customerId) => unwrap(await sb.from('design_projects').select('*').eq('customer_id', customerId).order('updated_at', { ascending: false })),
    listByJob: async (jobId) => unwrap(await sb.from('design_projects').select('*').eq('job_id', jobId).order('updated_at', { ascending: false })),
    get: async (id) => unwrap(await sb.from('design_projects').select('*, customers(name), jobs(title)').eq('id', id).single()),
    create: async (d) => unwrap(await sb.from('design_projects').insert(cleanDesign(d)).select().single()),
    update: async (id, updates) => unwrap(await sb.from('design_projects').update(cleanDesign(updates)).eq('id', id).select().single()),
    delete: async (id) => { await sb.from('design_projects').delete().eq('id', id); return { id }; },
  },

  lineItemTemplates: {
    list: async () => unwrap(await sb.from('line_item_templates').select('*').order('description')),
    create: async (t) => unwrap(await sb.from('line_item_templates').insert({ description: t.description, unit_price: toNumOrDefault(t.unit_price, 0), unit_price_max: t.unit_price_max ? toNumOrDefault(t.unit_price_max, null) : null, has_tier_pricing: toBoolInt(t.has_tier_pricing), budget_price: t.budget_price ? toNumOrDefault(t.budget_price, null) : null, budget_price_max: t.budget_price_max ? toNumOrDefault(t.budget_price_max, null) : null, budget_notes: toNullableText(t.budget_notes), has_size_pricing: toBoolInt(t.has_size_pricing), small_price: t.small_price ? toNumOrDefault(t.small_price, null) : null, small_price_max: t.small_price_max ? toNumOrDefault(t.small_price_max, null) : null, large_price: t.large_price ? toNumOrDefault(t.large_price, null) : null, large_price_max: t.large_price_max ? toNumOrDefault(t.large_price_max, null) : null, small_budget_price: t.small_budget_price ? toNumOrDefault(t.small_budget_price, null) : null, small_budget_price_max: t.small_budget_price_max ? toNumOrDefault(t.small_budget_price_max, null) : null, large_budget_price: t.large_budget_price ? toNumOrDefault(t.large_budget_price, null) : null, large_budget_price_max: t.large_budget_price_max ? toNumOrDefault(t.large_budget_price_max, null) : null, notes: toNullableText(t.notes), allow_quantity: toBoolInt(t.allow_quantity), category: toNullableText(t.category) }).select().single()),
    update: async (id, t) => unwrap(await sb.from('line_item_templates').update({ description: t.description, unit_price: toNumOrDefault(t.unit_price, 0), unit_price_max: t.unit_price_max ? toNumOrDefault(t.unit_price_max, null) : null, has_tier_pricing: toBoolInt(t.has_tier_pricing), budget_price: t.budget_price ? toNumOrDefault(t.budget_price, null) : null, budget_price_max: t.budget_price_max ? toNumOrDefault(t.budget_price_max, null) : null, budget_notes: toNullableText(t.budget_notes), has_size_pricing: toBoolInt(t.has_size_pricing), small_price: t.small_price ? toNumOrDefault(t.small_price, null) : null, small_price_max: t.small_price_max ? toNumOrDefault(t.small_price_max, null) : null, large_price: t.large_price ? toNumOrDefault(t.large_price, null) : null, large_price_max: t.large_price_max ? toNumOrDefault(t.large_price_max, null) : null, small_budget_price: t.small_budget_price ? toNumOrDefault(t.small_budget_price, null) : null, small_budget_price_max: t.small_budget_price_max ? toNumOrDefault(t.small_budget_price_max, null) : null, large_budget_price: t.large_budget_price ? toNumOrDefault(t.large_budget_price, null) : null, large_budget_price_max: t.large_budget_price_max ? toNumOrDefault(t.large_budget_price_max, null) : null, notes: toNullableText(t.notes), allow_quantity: toBoolInt(t.allow_quantity), category: toNullableText(t.category) }).eq('id', id).select().single()),
    delete: async (id) => { await sb.from('line_item_templates').delete().eq('id', id); return { id }; },
  },

  serviceCategories: {
    list: async () => unwrap(await sb.from('service_categories').select('*').order('sort_order')),
    create: async (c) => unwrap(await sb.from('service_categories').insert({ name: c.name, image_url: toNullableText(c.image_url) }).select().single()),
    update: async (id, c) => unwrap(await sb.from('service_categories').update({ name: c.name, image_url: toNullableText(c.image_url) }).eq('id', id).select().single()),
    delete: async (id) => { await sb.from('service_categories').delete().eq('id', id); return { id }; },
  },

  timeEntries: {
    list: async () => {
      const rows = unwrap(await sb.from('time_entries').select('*, employees(name)').order('work_date', { ascending: false }));
      return rows.map((r) => {
        r.employee_name = r.employees ? r.employees.name : '';
        delete r.employees;
        return r;
      });
    },
    getToday: async (employeeId, workDate) => {
      const rows = unwrap(await sb.from('time_entries').select('*').eq('employee_id', employeeId).eq('work_date', workDate));
      return rows[0] || null;
    },
    clockIn: async (employeeId, workDate) =>
      unwrap(await sb.from('time_entries').insert({ employee_id: employeeId, work_date: workDate, clock_in: new Date().toISOString() }).select().single()),
    startLunch: async (id) => unwrap(await sb.from('time_entries').update({ lunch_start: new Date().toISOString() }).eq('id', id).select().single()),
    endLunch: async (id) => unwrap(await sb.from('time_entries').update({ lunch_end: new Date().toISOString() }).eq('id', id).select().single()),
    clockOut: async (id) => unwrap(await sb.from('time_entries').update({ clock_out: new Date().toISOString() }).eq('id', id).select().single()),
  },

  jobEmployees: {
    listForJob: async (jobId) => unwrap(await sb.from('job_employees').select('employee_id').eq('job_id', jobId)).map((r) => r.employee_id),
    setForJob: async (jobId, employeeIds) => {
      await sb.from('job_employees').delete().eq('job_id', jobId);
      if (employeeIds.length) {
        await sb.from('job_employees').insert(employeeIds.map((employee_id) => ({ job_id: jobId, employee_id })));
      }
    },
  },

  reports: {
    getAvailableYears: async () => {
      const rows = unwrap(await sb.from('invoices').select('due_date, created_at'));
      const years = new Set(rows.map((r) => (r.due_date || r.created_at || '').slice(0, 4)).filter(Boolean));
      years.add(String(new Date().getFullYear()));
      return Array.from(years).sort().reverse();
    },
    getYearlyInvoiceReport: async (year) => {
      const allInvoices = unwrap(await sb.from('invoices').select('*, customers(name), jobs(title)'));
      const forYear = allInvoices.filter((inv) => (inv.due_date || inv.created_at || '').slice(0, 4) === String(year));
      return withTotals('invoices', 'invoice_items', 'invoice_id', forYear.map(mapInvoiceRow));
    },
  },

  settings: {
    get: async () => {
      const rows = unwrap(await sb.from('settings').select('*'));
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    },
    set: async (key, value) => {
      await sb.from('settings').upsert({ key, value });
      return { key, value };
    },
  },

  email: {
    sendEstimate: (id) => invokeFunction('send-notifications', { type: 'estimate', id }),
    sendInvoice: (id) => invokeFunction('send-notifications', { type: 'invoice', id }),
    sendJobReminder: (id) => invokeFunction('send-notifications', { type: 'job-reminder', id }),
    sendReviewRequest: (id) => invokeFunction('send-notifications', { type: 'review-request', id }),
    sendAnnouncement: (subject, message, customerIds) => invokeFunction('send-announcement', { subject, heading: subject, message, customerIds }),
    // REVIEW-CAMPAIGN-PATCH
    sendReviewCampaign: (customerIds, message, test) => invokeFunction('send-notifications', { type: 'review-campaign', customerIds, message, test: !!test }),
  },

  sms: {
    sendEstimateText: (quoteId) => invokeFunction('send-sms', { quoteId }),
  },

  // TWO-LINES-SYNC: texts sent from the work SIM by the Two Lines app, and
  // the texts/calls Two Lines logs back here.
  twoLines: {
    queue: async (toPhone, body, customerId) => unwrap(await sb.from('sms_queue')
      .insert({ to_phone: toPhone, body, customer_id: customerId || null }).select().single()),
    listQueue: async () => unwrap(await sb.from('sms_queue').select('*')
      .in('status', ['pending', 'sending', 'failed']).order('created_at')),
    retry: async (id) => unwrap(await sb.from('sms_queue').update({ status: 'pending', error: null }).eq('id', id).select()),
    cancel: async (id) => unwrap(await sb.from('sms_queue').update({ status: 'canceled' }).eq('id', id).select()),
    history: async ({ customerId, leadId }) => {
      let q = sb.from('communications').select('*').order('occurred_at', { ascending: false }).limit(50);
      q = customerId ? q.eq('customer_id', customerId) : q.eq('lead_id', leadId);
      return unwrap(await q);
    },
  },

  payments: {
    createLinkForInvoice: async (invoiceId) => {
      const result = await invokeFunction('create-payment-link', { invoiceId });
      if (!result.ok) return result;
      const invoice = await window.api.invoices.get(invoiceId);
      return { ok: true, invoice };
    },
  },

  automations: {
    listRuns: async () => unwrap(await sb.from('automation_runs').select('*').order('started_at', { ascending: false }).limit(20)),
  },

  app: {
    getPhoneAccessUrl: async () => null,
    getCalendarUrl: async () => `${SUPABASE_URL}/functions/v1/smooth-action?apikey=${SUPABASE_ANON_KEY}`,
  },

  auth: {
    logout: async () => {
      await sb.auth.signOut();
      window.location.href = 'login.html';
    },
  },
};

function mapCustomerName(row) {
  row.customer_name = row.customers ? row.customers.name : '';
  delete row.customers;
  return row;
}

function mapInvoiceRow(row) {
  row.customer_name = row.customers ? row.customers.name : '';
  row.job_title = row.jobs ? row.jobs.title : null;
  delete row.customers;
  delete row.jobs;
  return row;
}

function mapJobRows(rows) {
  return rows.map((row) => {
    row.customer_name = row.customers ? row.customers.name : '';
    row.customer_phone = row.customers ? row.customers.phone : '';
    delete row.customers;
    return row;
  });
}

function stripItems(obj) {
  const { items, ...rest } = obj;
  return rest;
}

function stripReceiptData(obj) {
  const { receipt_data, remove_receipt, ...rest } = obj;
  return rest;
}
