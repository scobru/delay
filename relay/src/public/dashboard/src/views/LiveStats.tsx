import { useEffect, useState } from 'react'

interface SystemStats {
  version?: string
  uptime?: number
  timestamp?: number
  memory?: { heapUsed: number; heapTotal: number; external: number; rss: number }
  cpu?: { user: number; system: number }
}

function LiveStats() {
  const [stats, setStats] = useState<SystemStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)

  useEffect(() => {
    async function fetchData() {
      try {
        const response = await fetch('/api/v1/system/stats.json')
        const data = await response.json()
        setStats(data)
        setLastUpdated(new Date())
      } catch (error) {
        console.error('Failed to fetch data:', error)
      } finally {
        setLoading(false)
      }
    }
    fetchData()
    const interval = setInterval(fetchData, 1000)
    return () => clearInterval(interval)
  }, [])

  const formatUptime = (ms: number) => {
    const totalSeconds = Math.floor(ms / 1000)
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`
  }

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-64 gap-4">
         <span className="loading loading-spinner loading-lg text-secondary"></span>
         <span className="text-[10px] font-black tracking-widest opacity-30 uppercase">Syncing Real-time Telemetry</span>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-8 max-w-6xl animate-in fade-in duration-500">
      {/* Telemetry Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 px-2">
         <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-secondary/10 flex items-center justify-center text-secondary">
               <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>
            </div>
            <div>
               <h2 className="text-2xl font-black tracking-tight leading-none mb-1">Live Telemetry</h2>
               <p className="text-[10px] font-black opacity-30 uppercase tracking-[0.2em]">System Health</p>
            </div>
         </div>
         {lastUpdated && (
           <div className="badge bg-base-300/50 border-0 py-3 px-4 gap-2 font-mono text-[10px] opacity-60">
              <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse"></span>
              SYNCED: {lastUpdated.toLocaleTimeString()}
           </div>
         )}
      </div>

      {/* Main Metric Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="glass-card p-6 rounded-2xl relative overflow-hidden group border-info/10">
          <div className="stat-title text-[10px] font-black opacity-30 uppercase tracking-[0.15em] mb-1">Relay Uptime</div>
          <div className="text-2xl font-black tracking-tight text-info mt-2">{stats?.uptime ? formatUptime(stats.uptime) : '--'}</div>
          <div className="text-[10px] font-bold opacity-40 mt-3 uppercase tracking-wide">Continuous uptime</div>
          <div className="absolute -right-2 -bottom-2 opacity-5 scale-150 group-hover:rotate-45 transition-transform duration-500">
             <svg xmlns="http://www.w3.org/2000/svg" width="60" height="60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
          </div>
        </div>

        {/* Memory Usage */}
        <div className="glass-card rounded-2xl overflow-hidden flex flex-col">
            <div className="p-6 border-b border-base-content/5">
               <h3 className="font-black text-xs uppercase tracking-widest opacity-50">Memory Footprint</h3>
            </div>
            <div className="p-8 flex-1 flex flex-col justify-center">
               <div className="flex items-end justify-between mb-4">
                  <div className="text-4xl font-black tracking-tighter">
                     {stats?.memory?.heapUsed ? Math.round(stats.memory.heapUsed / 1024 / 1024) : 0}
                     <span className="text-sm font-bold opacity-30 ml-2">MB</span>
                  </div>
                  <div className="text-[10px] font-black opacity-30 uppercase tracking-widest mb-1">HEAP USED</div>
               </div>
               <div className="w-full h-8 bg-base-300 rounded-xl overflow-hidden p-1 shadow-inner flex">
                  <div className="bg-primary h-full rounded-lg shadow-lg animate-pulse-slow" style={{ width: stats?.memory?.heapUsed && stats?.memory?.heapTotal ? `${(stats.memory.heapUsed / stats.memory.heapTotal) * 100}%` : '40%' }} />
               </div>
               <div className="flex justify-between mt-4 text-[10px] font-bold opacity-30 uppercase tracking-widest">
                  <span>RSS: {stats?.memory?.rss ? Math.round(stats.memory.rss / 1024 / 1024) : 0}MB</span>
                  <span>TOTAL: {stats?.memory?.heapTotal ? Math.round(stats.memory.heapTotal / 1024 / 1024) : 0}MB</span>
               </div>
            </div>
         </div>
      </div>
    </div>
  )
}

export default LiveStats
