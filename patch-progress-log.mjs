import fs from 'fs';

const file = 'src/extension.ts';
let s = fs.readFileSync(file, 'utf8');
let failures = [];

function replaceOnce(from, to, label) {
  const count = s.split(from).length - 1;
  if (count !== 1) {
    failures.push(`${label}: expected 1 occurrence, found ${count}`);
    return;
  }
  s = s.replace(from, to);
}

// 1. CSS: single clipped line -> scrollable log
replaceOnce(
  `.progress{display:none;padding:4px 10px;color:var(--vscode-descriptionForeground);font-style:italic;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
  `.progress{display:none;max-height:120px;overflow-y:auto;padding:4px 10px;color:var(--vscode-descriptionForeground);font-style:italic;font-size:11px}.progress-item{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
  'css'
);

// 2. renderProgress: replace text with append-only log rendering
replaceOnce(
  `function renderProgress(){const el=document.getElementById('progressLine');if(!el)return;if(state.processing&&state.progressText){el.style.display='block';el.textContent=state.progressText}else{el.style.display='none'}}`,
  `let progressLog=[];function renderProgress(){const el=document.getElementById('progressLine');if(!el)return;if(progressLog.length===0){el.style.display='none';return}el.style.display='block';el.replaceChildren();for(const t of progressLog.slice(-50)){const row=document.createElement('div');row.className='progress-item';row.textContent=t;row.title=t;el.appendChild(row)}el.scrollTop=el.scrollHeight}`,
  'renderProgress'
);

// 3. progress message handler: append to log instead of overwriting; reset on a new request
replaceOnce(
  `if(event.data.type==='progress'){state.progressText=event.data.text;renderProgress();return}`,
  `if(event.data.type==='progress'){const t=event.data.text;if(t==='Working on your request…')progressLog=[];if(progressLog[progressLog.length-1]!==t)progressLog.push(t);renderProgress();return}`,
  'progress handler'
);

if (failures.length) {
  console.error('PATCH FAILED:');
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}

fs.writeFileSync(file, s);
console.log('Patch applied: 3 replacements OK (persistent progress log)');
