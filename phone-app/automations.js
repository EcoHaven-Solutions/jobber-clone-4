(function () {
  const view = document.getElementById('view-automations');
  if (!view || !window.api) return;
  const pauseToggle = document.getElementById('scheduled-automations-paused');
  const saveStatus = document.getElementById('automation-save-status');
  const history = document.getElementById('automation-run-history');
  const historyStatus = document.getElementById('automation-history-status');

  function safeText(value) {
    const node = document.createElement('span');
    node.textContent = String(value ?? '');
    return node.innerHTML;
  }

  function runName(key) {
    return ({
      'daily-operations': 'Daily business operations',
      'hourly-payment-queue': 'Payment and approval queue',
      'lead-radar': 'Local lead radar',
      'daily-permit-scan': 'Daily permit scan',
      'daily-lead-email': 'Potential-lead email',
    })[key] || key;
  }

  function summaryText(summary) {
    if (!summary || typeof summary !== 'object') return '';
    const pairs = [];
    for (const [key, label] of Object.entries({
      sent: 'sent',
      queued: 'queued',
      scan_added: 'new permits',
      eligible_with_email: 'eligible with email',
      already_contacted: 'already contacted',
      accepted_by_gateway: 'accepted by gateway',
      delivery_uncertain: 'delivery uncertain',
      failed: 'failed',
    })) {
      if (summary[key] !== undefined && summary[key] !== null) pairs.push(label + ': ' + summary[key]);
    }
    return pairs.join(' · ');
  }

  async function loadRuns() {
    history.innerHTML = '<p class="today-empty">Loading run history…</p>';
    try {
      const rows = await window.api.automations.listRuns();
      if (!rows.length) {
        history.innerHTML = '<p class="today-empty">No run history yet. Scheduled runs will appear here.</p>';
        historyStatus.textContent = '';
        return;
      }
      history.innerHTML = rows.map((row) => {
        const when = row.finished_at || row.started_at;
        const date = when ? new Date(when).toLocaleString() : 'Unknown time';
        const status = String(row.status || 'unknown');
        const summary = summaryText(row.summary);
        return '<div class="automation-run-row">' +
          '<div><div class="automation-run-title">' + safeText(runName(row.automation_key)) + '</div>' +
          '<div class="automation-run-meta">' + safeText(date) + '</div></div>' +
          '<div class="automation-run-status">' + safeText(status) + '</div>' +
          (summary ? '<div class="automation-run-summary">' + safeText(summary) + '</div>' : '') +
          (row.error ? '<div class="automation-run-summary">' + safeText(row.error) + '</div>' : '') +
          '</div>';
      }).join('');
      historyStatus.textContent = rows.length + ' recent runs';
    } catch (error) {
      history.innerHTML = '<p class="today-empty">Could not load run history. ' + safeText(error.message || error) + '</p>';
    }
  }

  async function loadAutomationCenter() {
    saveStatus.textContent = 'Loading settings…';
    try {
      const settings = await window.api.settings.get();
      pauseToggle.checked = String(settings.scheduled_automations_paused || 'false') === 'true';
      saveStatus.textContent = pauseToggle.checked ? 'Scheduled work is paused.' : 'Scheduled work is active.';
    } catch (error) {
      saveStatus.textContent = 'Could not load automation settings.';
    }
    await loadRuns();
  }

  document.getElementById('btn-save-automation-state')?.addEventListener('click', async () => {
    const button = document.getElementById('btn-save-automation-state');
    button.disabled = true;
    saveStatus.textContent = 'Saving…';
    try {
      await window.api.settings.set('scheduled_automations_paused', pauseToggle.checked ? 'true' : 'false');
      saveStatus.textContent = pauseToggle.checked ? 'Scheduled work is paused.' : 'Scheduled work is active.';
      await loadRuns();
    } catch (error) {
      saveStatus.textContent = 'Could not save. ' + (error.message || error);
    } finally {
      button.disabled = false;
    }
  });
  document.getElementById('btn-automation-refresh')?.addEventListener('click', loadAutomationCenter);
  document.querySelector('.nav-item[data-view="automations"]')?.addEventListener('click', loadAutomationCenter);
})();