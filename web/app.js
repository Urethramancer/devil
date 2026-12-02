var autoscroll = true;
var hasScrolled = false;
var reconnecting = false;
var pendingEnv = [];
var currentRevealed = {};

document.addEventListener('DOMContentLoaded', function() {
  connectSSE();
  loadBuildCmd();
  pollStatus();
  setInterval(pollStatus, 2000);
  fetchEnv();
  initDivider();

  document.getElementById('autoscroll').addEventListener('change', function() {
    autoscroll = this.checked;
  });

  document.getElementById('logfilter').addEventListener('input', function() {
    var q = this.value.toLowerCase();
    var lines = document.querySelectorAll('#loglines .line');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (q === '' || line.textContent.toLowerCase().indexOf(q) !== -1) {
        line.style.display = '';
      } else {
        line.style.display = 'none';
      }
    }
  });

  document.getElementById('loglines').addEventListener('scroll', function() {
    var el = this;
    var atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
    if (!atBottom) hasScrolled = true;
    if (atBottom) hasScrolled = false;
  });
});

function connectSSE() {
  reconnecting = false;
  var sse = new EventSource('/api/events');

  sse.addEventListener('log', function(e) {
    var data = JSON.parse(e.data);
    addLogLine(data.time, data.line, false);
  });

  sse.addEventListener('build-start', function(e) {
    var data = JSON.parse(e.data);
    addLogLine('', '>> BUILD: ' + data.cmd, true);
  });

  sse.addEventListener('build-end', function(e) {
    var data = JSON.parse(e.data);
    var msg = data.success ? '>> BUILD SUCCEEDED' : '>> BUILD FAILED: ' + (data.output || '');
    addLogLine('', msg, true);
  });

  sse.onerror = function() {
    if (reconnecting) return;
    reconnecting = true;
    sse.close();
    setTimeout(connectSSE, 2000);
  };
}

function addLogLine(time, text, isBuild) {
  var el = document.getElementById('loglines');
  var div = document.createElement('div');
  div.className = 'line' + (isBuild ? ' build' : '');
  if (time) text = time + '  ' + text;

  var filter = document.getElementById('logfilter').value.toLowerCase();
  if (filter !== '' && text.toLowerCase().indexOf(filter) === -1) {
    div.style.display = 'none';
  }

  div.textContent = text;
  el.appendChild(div);

  while (el.children.length > 5000) {
    el.removeChild(el.firstChild);
  }

  if (autoscroll && !hasScrolled) {
    el.scrollTop = el.scrollHeight;
  }
}

function pollStatus() {
  fetch('/api/status')
    .then(function(r) { return r.json(); })
    .then(function(s) {
      document.getElementById('dot').className = 'dot ' + (s.running ? 'on' : 'off');
      document.getElementById('st-running').textContent = s.running ? 'Running' : 'Stopped';
      document.getElementById('st-pid').textContent = s.pid || '-';
      document.getElementById('st-uptime').textContent = s.uptime || '-';
      document.getElementById('st-restarts').textContent = s.restarts;
      document.getElementById('st-watching').textContent = s.watching ? 'ON' : 'OFF';
      document.getElementById('st-program').textContent = s.program + ' ' + (s.args || []).join(' ');
      var pauseBtn = document.getElementById('btn-pause');
      pauseBtn.textContent = s.watching ? 'Pause' : 'Resume';
    })
    .catch(function() {});
}

// --- Environment ---

var sensitivePatterns = ['KEY', 'PASSWORD', 'PASSWD', 'SECRET', 'TOKEN',
  'AWS_ACCESS', 'AWS_SECRET', 'CREDENTIAL', 'PRIVATE',
  'AUTH', 'SIGNING', 'CERT', 'CERTIFICATE',
  'API_KEY', 'ACCESS_KEY', 'ENCRYPT'];

function isSensitive(key) {
  var upper = key.toUpperCase();
  for (var i = 0; i < sensitivePatterns.length; i++) {
    if (upper.indexOf(sensitivePatterns[i]) !== -1) return true;
  }
  return false;
}

function checkJSON(r) {
  if (!r.ok) {
    return r.text().then(function(t) {
      throw new Error(t || r.statusText);
    });
  }
  return r.json();
}

function reportError(err) {
  if (err && err.message) {
    addLogLine('', '>> ERROR: ' + err.message, true);
  }
}

function fetchEnv() {
  fetch('/api/env')
    .then(checkJSON)
    .then(function(data) {
      pendingEnv = (data.pending || []).map(function(e) {
        return {key: e.key, value: e.value, masked: e.masked, display: e.display || ''};
      });
      renderEnvList('env-current', data.current || [], false);
      renderEnvList('env-pending', pendingEnv, true);
      updatePendingCount();
    })
    .catch(reportError);
}

function updatePendingCount() {
  var countEl = document.getElementById('pending-count');
  if (countEl) countEl.textContent = pendingEnv.length + ' var(s)';
}

function renderEnvList(id, entries, editable) {
  var el = document.getElementById(id);
  el.textContent = '';
  if (!entries || entries.length === 0) {
    var empty = document.createElement('div');
    empty.style.color = '#999';
    empty.style.fontSize = '12px';
    empty.textContent = '(empty)';
    el.appendChild(empty);
    return;
  }
  var table = document.createElement('table');
  table.className = 'env-table';
  for (var i = 0; i < entries.length; i++) {
    (function(idx, e) {
      var tr = document.createElement('tr');
      var tdKey = document.createElement('td');
      tdKey.style.maxWidth = '120px';
      tdKey.textContent = e.key;
      tr.appendChild(tdKey);

      var tdVal = document.createElement('td');
      tdVal.style.maxWidth = '140px';
      tdVal.appendChild(renderValueCell(e, idx, editable));
      tr.appendChild(tdVal);

      if (editable) {
        var tdRm = document.createElement('td');
        var btn = document.createElement('button');
        btn.className = 'rm';
        btn.textContent = '\u00d7';
        btn.addEventListener('click', function() { removeEnv(idx); });
        tdRm.appendChild(btn);
        tr.appendChild(tdRm);
      }
      table.appendChild(tr);
    })(i, entries[i]);
  }
  el.appendChild(table);
}

function renderValueCell(e, idx, editable) {
  var val = e.value;
  var key = e.key;
  if (editable) {
    if (e._editing) {
      var input = document.createElement('input');
      input.type = 'text';
      input.id = 'edit-' + idx;
      input.value = val;
      var committed = false;
      var finish = function() {
        if (committed) return;
        committed = true;
        commitEdit(idx, input.value);
      };
      input.addEventListener('blur', finish);
      input.addEventListener('keydown', function(ev) {
        if (ev.key === 'Enter') finish();
      });
      return input;
    }
    var span = document.createElement('span');
    span.className = 'env-val';
    var hasHidden = e.masked || !!e.display;
    if (hasHidden && !e._revealed) {
      span.textContent = e.masked ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' : e.display;
      span.addEventListener('click', function() { toggleReveal(idx); });
    } else {
      span.textContent = val;
      span.addEventListener('click', function() { startEdit(idx); });
    }
    return span;
  }

  var revealed = !!currentRevealed[key];
  var cSpan = document.createElement('span');
  var cHidden = e.masked || !!e.display;
  cSpan.className = 'env-val' + (e.masked ? ' masked' : '');
  if (cHidden && !revealed) {
    cSpan.textContent = e.masked ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' : e.display;
  } else {
    cSpan.textContent = val;
  }
  cSpan.addEventListener('click', function() { toggleCurrentReveal(key); });
  return cSpan;
}

function toggleCurrentReveal(key) {
  if (currentRevealed[key]) {
    delete currentRevealed[key];
  } else {
    currentRevealed[key] = true;
  }
  fetchEnvCurrentOnly();
}

function fetchEnvCurrentOnly() {
  fetch('/api/env')
    .then(checkJSON)
    .then(function(data) {
      renderEnvList('env-current', data.current || [], false);
    })
    .catch(reportError);
}

function toggleReveal(idx) {
  pendingEnv[idx]._revealed = !pendingEnv[idx]._revealed;
  renderEnvList('env-pending', pendingEnv, true);
}

function startEdit(idx) {
  if (pendingEnv[idx].masked) {
    pendingEnv[idx]._revealed = true;
  }
  pendingEnv[idx]._editing = true;
  renderEnvList('env-pending', pendingEnv, true);
  setTimeout(function() {
    var input = document.getElementById('edit-' + idx);
    if (input) {
      input.focus();
      input.select();
    }
  }, 50);
}

function commitEdit(idx, newValue) {
  if (!pendingEnv[idx]) return;
  pendingEnv[idx].value = newValue;
  pendingEnv[idx].display = '';
  pendingEnv[idx]._editing = false;
  delete pendingEnv[idx]._revealed;
  renderEnvList('env-pending', pendingEnv, true);
}

function removeEnv(idx) {
  pendingEnv.splice(idx, 1);
  renderEnvList('env-pending', pendingEnv, true);
  updatePendingCount();
}

function addEnv() {
  var key = document.getElementById('add-key').value.trim();
  var val = document.getElementById('add-val').value.trim();
  if (!key) return;
  var entry = {
    key: key,
    value: val,
    masked: isSensitive(key),
    display: ''
  };
  var updated = false;
  for (var i = 0; i < pendingEnv.length; i++) {
    if (pendingEnv[i].key === key) {
      pendingEnv[i] = entry;
      updated = true;
      break;
    }
  }
  if (!updated) {
    pendingEnv.push(entry);
  }
  document.getElementById('add-key').value = '';
  document.getElementById('add-val').value = '';
  renderEnvList('env-pending', pendingEnv, true);
  updatePendingCount();
}

function loadEnvFile() {
  var path = document.getElementById('env-file').value.trim();
  if (!path) return;
  fetch('/api/env/load', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'devil' },
    body: JSON.stringify({ path: path })
  })
    .then(checkJSON)
    .then(function(data) {
      pendingEnv = (data.pending || []).map(function(e) {
        return {key: e.key, value: e.value, masked: e.masked, display: e.display || ''};
      });
      renderEnvList('env-pending', pendingEnv, true);
      renderEnvList('env-current', data.current || [], false);
      updatePendingCount();
    })
    .catch(reportError);
}

function applyEnv() {
  var vars = pendingEnv.map(function(e) { return e.key + '=' + e.value; });
  fetch('/api/env', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'devil' },
    body: JSON.stringify({ vars: vars })
  })
    .then(checkJSON)
    .then(function() {
      return fetch('/api/env/apply', {
        method: 'POST',
        headers: { 'X-Requested-With': 'devil' }
      }).then(checkJSON);
    })
    .then(function() {
      pollStatus();
      fetchEnv();
      setTimeout(pollStatus, 500);
    })
    .catch(reportError);
}

// --- Actions ---

function api(action) {
  fetch('/api/' + action, {
    method: 'POST',
    headers: { 'X-Requested-With': 'devil' }
  })
    .then(checkJSON)
    .then(function() { pollStatus(); })
    .catch(reportError);
}

function signal(name) {
  fetch('/api/signal/' + name, {
    method: 'POST',
    headers: { 'X-Requested-With': 'devil' }
  })
    .then(checkJSON)
    .catch(reportError);
}

function build() {
  var cmd = document.getElementById('build-cmd').value.trim();
  if (!cmd) return;
  saveBuildCmd();
  fetch('/api/build', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'devil' },
    body: JSON.stringify({ cmd: cmd })
  })
    .then(checkJSON)
    .catch(reportError);
}

// --- Cookie helpers ---

function loadBuildCmd() {
  var cmd = getCookie('devil-buildcmd');
  if (cmd) {
    document.getElementById('build-cmd').value = decodeURIComponent(cmd);
  }
}

function saveBuildCmd() {
  var cmd = document.getElementById('build-cmd').value.trim();
  setCookie('devil-buildcmd', encodeURIComponent(cmd), 365);
}

function getCookie(name) {
  var match = document.cookie.match(new RegExp('(^| )' + name + '=([^;]+)'));
  return match ? match[2] : null;
}

function setCookie(name, value, days) {
  var d = new Date();
  d.setTime(d.getTime() + days * 86400000);
  document.cookie = name + '=' + value + ';expires=' + d.toUTCString() + ';path=/;SameSite=Lax';
}

// --- Draggable divider ---

function initDivider() {
  var divider = document.getElementById('divider');
  var sidebar = document.getElementById('sidebar');
  var main = document.getElementById('main');
  var isDragging = false;

  // Restore saved width
  var saved = localStorage.getItem('devil-sidebar-width');
  if (saved) {
    sidebar.style.width = Math.max(200, Math.min(window.innerWidth * 0.7, parseInt(saved, 10))) + 'px';
  }

  divider.addEventListener('mousedown', function(e) {
    isDragging = true;
    main.classList.add('dragging');
    e.preventDefault();
  });

  document.addEventListener('mousemove', function(e) {
    if (!isDragging) return;
    var w = Math.max(200, Math.min(window.innerWidth * 0.7, e.clientX - main.getBoundingClientRect().left));
    sidebar.style.width = w + 'px';
  });

  document.addEventListener('mouseup', function() {
    if (!isDragging) return;
    isDragging = false;
    main.classList.remove('dragging');
    var w = parseInt(sidebar.style.width, 10);
    localStorage.setItem('devil-sidebar-width', w);
  });
}
