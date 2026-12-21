(() => {
  const el = id => document.getElementById('rpc-' + id);
  const day = el('day');
  const body = el('body');
  const fmt = n => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 1 });
  function add(parent, tag, value) {
    const node = document.createElement(tag);
    if (value !== undefined) node.textContent = value;
    return parent.appendChild(node);
  }
  function render({ rows, dates, day: selected, warning }) {
    day.replaceChildren(...dates.map(d => new Option(d,d)));
    day.value = selected;
    body.replaceChildren();
    if (warning) add(body,'p',warning);
    const group = name => rows.filter(r=>r.group === name).sort((a,b)=>(b.credits||0)-(a.credits||0));
    const total = (name,k) => group(name).reduce((sum,r)=>sum+(r[k]||0),0);
    const stats = add(body,'div');
    stats.className = 'rpc-stats';
    for (const [label,value] of [
      ['RPC attempts',total('Trigger','calls')],['Est. credits',total('Trigger','credits')],
      ['Auto batches',total('Summary','batches')],['Asset reruns',total('Rerun','runs')],
      ['No action',total('Rerun','noAction')],['No-action credits',total('Rerun','idleCredits')]
    ]) add(add(stats,'div',label),'strong',fmt(value));
    add(body,'p','Local HTTP JSON-RPC attempts, including retries and fallback. Estimates use 10 credits per getProgramAccounts and 1 per other GM call. WebSocket traffic is excluded. Each table shows a different view of the same activity.');
    const columns = {calls:'Calls',credits:'Est. credits',retries:'Retries',fallback:'Fallback'};
    function table(name,title,fields) {
      const data = group(name);
      if (!data.length) return;
      add(body,'h3',title);
      const table = add(add(body,'section'),'table');
      const header = add(add(table,'thead'),'tr');
      for (const label of [name,...Object.values(fields)]) add(header,'th',label);
      const list = add(table,'tbody');
      for (const row of data) {
        const tr = add(list,'tr');
        add(tr,'td',row.label);
        for (const key of Object.keys(fields)) add(tr,'td',key==='ttl'
          ? (row.timed ? fmt(row.remainingMs/1000/row.timed) : '—') : fmt(row[key]));
      }
    }
    table('Trigger','What initiated the requests',columns);
    add(body,'p',fmt(total('Summary','laterCalls'))+' additional calls ('+fmt(total('Summary','laterCredits'))+' est. credits) came from other triggers reloading entries evicted by automatic reruns. These are already included in the totals.');
    table('Rerun','Automatic reruns by asset and signal',{runs:'Runs',actions:'Actions',noAction:'No action',errors:'Errors',calls:'Calls',credits:'Est. credits',idleCalls:'Idle calls',idleCredits:'Idle credits'});
    add(body,'p','Each batch may include several assets. Actions count confirmed placements, cancellations and immediate fills. Idle calls and credits belong to completed asset reruns with no confirmed action. Errors are separate.');
    table('Method','RPC methods',columns);
    table('Purpose','Request purpose by method',columns);
    table('Cache','Cache activity',{hits:'Hits',misses:'Misses',forced:'Forced reads',evicted:'Entries evicted'});
    table('Invalidation','Evictions by cache, trigger and reason',{evicted:'Entries',ttl:'Avg. TTL left (s)'});
    table('Reload','First reload after eviction',columns);
    add(body,'p',fmt(total('Summary','calls'))+' distinct calls followed evictions. Nested cache reloads may overlap. Forced reads are excluded from the forced cache’s reload count. These calls are not necessarily avoidable.');
    if (!rows.length) add(body,'p','No activity recorded for this UTC day yet.');
  }

  let sequence = 0;
  async function refresh(date) {
    const request = ++sequence;
    body.textContent = 'Reading local counters…';
    try {
      const result = await window.botApi.getRpcUsage(date);
      if (request === sequence) render(result);
    } catch {
      if (request === sequence) body.textContent = 'Unable to read local RPC history.';
    }
  }
  el('open').onclick = () => { el('dialog').showModal(); void refresh(); };
  el('close').onclick = () => el('dialog').close();
  day.onchange = el('refresh').onclick = () => void refresh(day.value);
})();
