export interface Env {
  AI: any;
  DB: D1Database;
  VECTORIZE: VectorizeIndex; // Matches your "VECTORIZE" binding
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // 1. API: CLEAR DATABASE - Resets the prototype environment
    if (request.method === "POST" && url.pathname === "/api/clear") {
      await env.DB.prepare("DELETE FROM feedback").run();
      // Resetting Vectorize would require re-creating the index via CLI
      return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
    }

    // 2. API: INGESTION - Analyzes with Llama 3, stores in D1, and indexes in Vectorize
    if (request.method === "POST" && url.pathname === "/api/ingest") {
      const { text, source, date } = await request.json() as { text: string, source: string, date?: string };
      
      const aiRes = await env.AI.run("@cf/meta/llama-3-8b-instruct", {
        prompt: `Analyze feedback: "${text}". Provide 1-sentence summary and sentiment (Positive/Negative/Neutral).`
      });

      const sentiment = aiRes.response.includes("Positive") ? "Positive" : 
                        aiRes.response.includes("Negative") ? "Negative" : "Neutral";
      const id = crypto.randomUUID();
      const createdAt = date || new Date().toISOString();

      // Store in D1
      await env.DB.prepare("INSERT INTO feedback (id, content, source, sentiment, analysis, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, text, source, sentiment, aiRes.response, createdAt).run();

      // Index in Vectorize
      const embedding = await env.AI.run("@cf/baai/bge-base-en-v1.5", { text: [text] });
      await env.VECTORIZE.upsert([{ id: id, values: embedding.data[0] }]);

      return new Response(JSON.stringify({ success: true }), { headers: { "Content-Type": "application/json" } });
    }

    // 3. API: SEARCH & STATS - Semantic filtering and dynamic aggregation
    if (url.pathname === "/api/search") {
      const q = url.searchParams.get("q") || "";
      const embedding = await env.AI.run("@cf/baai/bge-base-en-v1.5", { text: [q] });
      const vectors = await env.VECTORIZE.query(embedding.data[0], { topK: 10 });
      const ids = vectors.matches.map(m => m.id);
      
      if (ids.length === 0) return new Response(JSON.stringify({ results: [], stats: [] }));

      const placeholders = ids.map(() => '?').join(',');
      const results = await env.DB.prepare(`SELECT * FROM feedback WHERE id IN (${placeholders}) ORDER BY created_at DESC`).bind(...ids).all();
      const stats = await env.DB.prepare(`SELECT source, COUNT(*) as total, SUM(CASE WHEN sentiment = 'Positive' THEN 1 ELSE 0 END) as pos, SUM(CASE WHEN sentiment = 'Negative' THEN 1 ELSE 0 END) as neg FROM feedback WHERE id IN (${placeholders}) GROUP BY source`).bind(...ids).all();

      return new Response(JSON.stringify({ results: results.results, stats: stats.results }), { headers: { "Content-Type": "application/json" } });
    }

    // 4. API: GLOBAL STATS & HISTORY
    if (url.pathname === "/api/stats") {
      const sql = "SELECT source, COUNT(*) as total, SUM(CASE WHEN sentiment = 'Positive' THEN 1 ELSE 0 END) as pos, SUM(CASE WHEN sentiment = 'Negative' THEN 1 ELSE 0 END) as neg FROM feedback GROUP BY source";
      const { results } = await env.DB.prepare(sql).all();
      return new Response(JSON.stringify(results));
    }

    if (url.pathname === "/api/history") {
      const { results } = await env.DB.prepare("SELECT * FROM feedback ORDER BY created_at DESC LIMIT 20").all();
      return new Response(JSON.stringify(results));
    }

    return new Response(renderUI(), { headers: { "Content-Type": "text/html" } });
  }
};

function renderUI() {
  return `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="UTF-8">
    <script src="https://cdn.tailwindcss.com"></script>
    <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
    <title>Cloudflare Feedback Intelligence</title>
  </head>
  <body class="bg-slate-50 min-h-screen p-8 font-sans text-slate-900">
    <div class="max-w-6xl mx-auto">
      
      <div class="flex justify-center mb-10">
        <div class="bg-slate-200 p-1 rounded-xl flex gap-1 shadow-inner border border-slate-300">
          <button onclick="switchView('analysis')" id="tab-analysis" class="px-8 py-2 rounded-lg font-bold transition bg-white shadow-sm text-orange-600 border border-slate-100">AI Ingestor</button>
          <button onclick="switchView('dashboard')" id="tab-dashboard" class="px-8 py-2 rounded-lg font-bold transition text-slate-500">PM Dashboard</button>
        </div>
      </div>

      <div id="view-analysis" class="bg-white p-12 rounded-3xl shadow-xl border border-slate-200 text-center">
        <h1 class="text-3xl font-black text-orange-600 mb-6 tracking-tight">Data Simulation Engine</h1>
        <div class="flex flex-col md:flex-row gap-4 justify-center">
          <button onclick="processBatch()" id="batch-btn" class="bg-orange-500 text-white font-black py-4 px-12 rounded-2xl shadow-lg hover:scale-105 transition active:scale-95">Process 20 Mock Items</button>
          <button onclick="clearDB()" id="clear-btn" class="bg-slate-100 text-slate-500 font-bold py-4 px-12 rounded-2xl border border-slate-200 hover:bg-red-50 hover:text-red-600 transition">Clean Database</button>
        </div>
      </div>

      <div id="view-dashboard" class="hidden space-y-8">
        
        <div class="flex items-center gap-4">
          <input id="search-input" type="text" placeholder="AI Semantic Filter (e.g. 'ui issues')..." class="flex-grow p-4 border rounded-2xl shadow-sm outline-none bg-white focus:ring-2 focus:ring-orange-500 transition">
          <button onclick="performSearch()" class="bg-slate-800 text-white px-10 rounded-2xl font-bold shadow-lg hover:bg-black transition">Search</button>
          <button onclick="loadDashboard()" class="text-slate-400 font-bold px-4 hover:text-slate-600 transition">Reset</button>
          <div class="flex items-center gap-2 text-[10px] font-black uppercase text-slate-400 bg-slate-100 px-3 py-1 rounded-full border">
            <div class="w-2 h-2 bg-green-500 rounded-full animate-pulse"></div> Live Sync
          </div>
        </div>

        <div id="widgets" class="grid grid-cols-1 md:grid-cols-4 gap-4"></div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-8">
          <div class="bg-white p-6 rounded-3xl shadow-xl border border-slate-100 h-80"><canvas id="sourceChart"></canvas></div>
          <div class="bg-white p-6 rounded-3xl shadow-xl border border-slate-100 h-80"><canvas id="sentimentChart"></canvas></div>
        </div>

        <div class="bg-white rounded-3xl shadow-2xl overflow-hidden border border-slate-100">
          <table class="w-full text-left">
            <thead class="bg-slate-50 border-b">
              <tr>
                <th class="p-4 text-xs font-bold uppercase text-slate-500 tracking-wider">Source</th>
                <th class="p-4 text-xs font-bold uppercase text-slate-500 tracking-wider">Date</th>
                <th class="p-4 text-xs font-bold uppercase text-slate-500 tracking-wider">Feedback Content</th>
                <th class="p-4 text-xs font-bold uppercase text-slate-500 tracking-wider text-right">Sentiment</th>
              </tr>
            </thead>
            <tbody id="table-body"></tbody>
          </table>
        </div>
      </div>
    </div>

    <script>
      let sChart, pChart, refreshInterval;
      let isSearching = false;

      // 20 MOCK ITEMS FOR ROBUST SIMULATION
      const mockBatch = [
        { source: "Discord", text: "Mobile checkout is broken! Button hidden.", date: "2026-01-10" },
        { source: "GitHub", text: "Add dark mode toggle to the web console.", date: "2026-01-12" },
        { source: "Email", text: "Stability is great this month!", date: "2026-01-15" },
        { source: "Twitter", text: "@Cloudflare dashboard is slow.", date: "2026-01-18" },
        { source: "Discord", text: "Can we get server alert notifications?", date: "2026-01-20" },
        { source: "GitHub", text: "BUG: API returns 500 when metadata empty.", date: "2026-01-22" },
        { source: "Email", text: "Onboarding flow for new team is clunky.", date: "2026-01-25" },
        { source: "Twitter", text: "Just deployed my first AI app. Dx is amazing!", date: "2026-01-28" },
        { source: "Email", text: "Disappointed with the recent price hike.", date: "2026-01-29" },
        { source: "GitHub", text: "Typo in README fixed via PR #42.", date: "2026-01-30" },
        { source: "Discord", text: "Account logout bug every refresh.", date: "2026-01-05" },
        { source: "Twitter", text: "Support team responded in 5 mins!", date: "2026-01-07" },
        { source: "Email", text: "AI analysis credits calculation is confusing.", date: "2026-01-08" },
        { source: "GitHub", text: "PR opened for dark mode support.", date: "2026-01-14" },
        { source: "Discord", text: "snappier UI than last version. love it.", date: "2026-01-16" },
        { source: "Twitter", text: "Llama 3 on Workers is blazing fast.", date: "2026-01-19" },
        { source: "Email", text: "Password reset link landed in spam.", date: "2026-01-23" },
        { source: "GitHub", text: "D1 query execution lag on joins.", date: "2026-01-24" },
        { source: "Twitter", text: "Vectorize needs a visual explorer.", date: "2026-01-26" },
        { source: "Discord", text: "Frustrating UI in logs export settings.", date: "2026-01-27" }
      ];

      function switchView(view) {
        document.getElementById('view-analysis').classList.toggle('hidden', view !== 'analysis');
        document.getElementById('view-dashboard').classList.toggle('hidden', view !== 'dashboard');
        const active = "px-8 py-2 rounded-lg font-bold transition bg-white shadow-sm text-orange-600 border border-slate-100";
        const inactive = "px-8 py-2 rounded-lg font-bold transition text-slate-500";
        document.getElementById('tab-analysis').className = view === 'analysis' ? active : inactive;
        document.getElementById('tab-dashboard').className = view === 'dashboard' ? active : inactive;
        
        if (view === 'dashboard') {
          loadDashboard();
          // AUTOREFRESH: Polls every 5 seconds if not searching
          refreshInterval = setInterval(() => {
            if (!isSearching) loadDashboard();
          }, 5000);
        } else {
          clearInterval(refreshInterval);
        }
      }

      async function processBatch() {
        const btn = document.getElementById('batch-btn');
        btn.disabled = true; btn.innerText = "Analyzing & Storing 20 Items...";
        for (const item of mockBatch) await fetch('/api/ingest', { method: 'POST', body: JSON.stringify(item) });
        btn.innerText = "Batch Complete!"; btn.classList.replace('bg-orange-500', 'bg-green-500');
      }

      async function clearDB() {
        if(!confirm("Wipe D1 Database?")) return;
        const btn = document.getElementById('clear-btn'); btn.innerText = "Cleaning...";
        await fetch('/api/clear', { method: 'POST' });
        btn.innerText = "Clean Database"; alert("D1 Database cleared.");
      }

      function updateCharts(stats) {
        if (sChart) sChart.destroy(); if (pChart) pChart.destroy();
        sChart = new Chart(document.getElementById('sourceChart'), {
          type: 'doughnut',
          data: { labels: stats.map(s=>s.source), datasets: [{ data: stats.map(s=>s.total), backgroundColor: ['#f97316', '#3b82f6', '#10b981', '#6366f1'] }] },
          options: { maintainAspectRatio: false, plugins: { title: { display: true, text: 'Volume by Source', font: { weight: 'bold' } } } }
        });
        const pos = stats.reduce((acc, s) => acc + (s.pos || 0), 0);
        const neg = stats.reduce((acc, s) => acc + (s.neg || 0), 0);
        const neu = stats.reduce((acc, s) => acc + (s.total - s.pos - s.neg), 0);
        pChart = new Chart(document.getElementById('sentimentChart'), {
          type: 'pie',
          data: { labels: ['Pos', 'Neg', 'Neutral'], datasets: [{ data: [pos, neg, neu], backgroundColor: ['#10b981', '#ef4444', '#94a3b8'] }] },
          options: { maintainAspectRatio: false, plugins: { title: { display: true, text: 'Global Pulse', font: { weight: 'bold' } } } }
        });
      }

      async function performSearch() {
        isSearching = true;
        const q = document.getElementById('search-input').value;
        if (!q) { isSearching = false; loadDashboard(); return; }
        const res = await fetch(\`/api/search?q=\${encodeURIComponent(q)}\`);
        const data = await res.json();
        renderDashboard(data.results, data.stats);
      }

      async function loadDashboard() {
        const stats = await (await fetch('/api/stats')).json();
        const history = await (await fetch('/api/history')).json();
        renderDashboard(history, stats);
      }

      function renderDashboard(results, stats) {
        document.getElementById('widgets').innerHTML = stats.map(s => \`
          <div class="bg-white p-6 rounded-2xl border border-slate-100 shadow-sm hover:shadow-md transition">
            <div class="text-[10px] font-black uppercase text-slate-400 mb-1 tracking-widest">$\{s.source\}</div>
            <div class="text-3xl font-black text-slate-800">$\{s.total\}</div>
            <div class="mt-2 text-[10px] flex gap-2 font-bold uppercase tracking-tight">
              <span class="text-green-600">Pos: $\{s.pos || 0\}</span>
              <span class="text-red-600">Neg: $\{s.neg || 0\}</span>
            </div>
          </div>\`).join('');

        document.getElementById('table-body').innerHTML = results.map(h => {
          // COLOR LOGIC FIX: Neutral is Gray
          const colorClass = h.sentiment === 'Positive' ? 'bg-green-100 text-green-700' : 
                             h.sentiment === 'Neutral' ? 'bg-slate-100 text-slate-700' : 
                             'bg-red-100 text-red-700';
          return \`
            <tr class="border-b last:border-0 hover:bg-slate-50 transition">
              <td class="p-4 text-xs font-bold text-slate-400 uppercase tracking-tighter">$\{h.source\}</td>
              <td class="p-4 text-xs font-medium text-slate-400 whitespace-nowrap">$\{h.created_at.split('T')[0]\}</td>
              <td class="p-4 text-sm font-medium text-slate-700 leading-snug">$\{h.content\}</td>
              <td class="p-4 text-right"><span class="px-2 py-1 rounded text-[10px] font-black uppercase $\{colorClass\} tracking-wider">$\{h.sentiment\}</span></td>
            </tr>\`;
        }).join('');
        updateCharts(stats);
      }
    </script>
  </body>
  </html>`;
}