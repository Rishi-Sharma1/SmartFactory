import React from 'react';
import { Thermometer, Activity, Gauge, WifiOff, CheckCircle2, ShieldCheck, AlertTriangle, Clock } from 'lucide-react';
import { LineChart, Line, ResponsiveContainer, Tooltip } from 'recharts';
import { useTelemetryData } from '../../hooks/useTelemetryData';
import clsx from 'clsx';

interface TelemetryMetricsProps {
  machineId: string;
}

export const TelemetryMetrics: React.FC<TelemetryMetricsProps> = ({ machineId }) => {
  const { readings, latestReading, healthPrediction, isStale, isLoading } = useTelemetryData(machineId);

  if (isLoading) {
    return (
      <div className="animate-pulse flex items-center justify-between p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg text-xs text-slate-400">
        Loading sensor telemetry...
      </div>
    );
  }

  const temp = latestReading?.temperature ?? 0;
  const vib = latestReading?.vibration ?? 0;
  const rpm = latestReading?.rpm ?? 0;

  // Threshold status highlights
  const isHighTemp = temp > 85.0;
  const isHighVib = vib > 5.0;
  const isRpmAbnormal = rpm > 0 && (rpm < 800 || rpm > 3000);

  return (
    <div className="space-y-3 mt-4 pt-4 border-t border-slate-200 dark:border-slate-800">
      {/* Header & Stale Signal Indicator */}
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
          <Activity className="w-3.5 h-3.5 text-blue-500" />
          Live IoT Telemetry Node
        </span>

        {isStale ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-amber-100 dark:bg-amber-950/80 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-800 animate-pulse">
            <WifiOff className="w-3 h-3 text-amber-500" />
            Stale / No Signal (30s+)
          </span>
        ) : latestReading ? (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">
            <CheckCircle2 className="w-3 h-3 text-emerald-500" />
            Signal Active (10s)
          </span>
        ) : (
          <span className="text-xs text-slate-400">No Signal Data</span>
        )}
      </div>

      {/* Metric Badges Grid */}
      <div className="grid grid-cols-3 gap-2">
        {/* Temperature Badge */}
        <div
          className={clsx(
            'p-2.5 rounded-lg border flex flex-col justify-between transition-colors',
            isHighTemp
              ? 'bg-red-50 dark:bg-red-950/50 border-red-300 dark:border-red-800 text-red-700 dark:text-red-300'
              : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700/60 text-slate-700 dark:text-slate-200'
          )}
        >
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-1">
            <span className="flex items-center gap-1">
              <Thermometer className="w-3.5 h-3.5 text-red-500" /> Temp
            </span>
            <span className="text-[10px]">°C</span>
          </div>
          <div className="text-sm font-bold tracking-tight">
            {latestReading ? `${temp.toFixed(1)}°C` : '--'}
          </div>
        </div>

        {/* Vibration Badge */}
        <div
          className={clsx(
            'p-2.5 rounded-lg border flex flex-col justify-between transition-colors',
            isHighVib
              ? 'bg-amber-50 dark:bg-amber-950/50 border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300'
              : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700/60 text-slate-700 dark:text-slate-200'
          )}
        >
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-1">
            <span className="flex items-center gap-1">
              <Activity className="w-3.5 h-3.5 text-amber-500" /> Vib
            </span>
            <span className="text-[10px]">mm/s</span>
          </div>
          <div className="text-sm font-bold tracking-tight">
            {latestReading ? `${vib.toFixed(2)}` : '--'}
          </div>
        </div>

        {/* RPM Badge */}
        <div
          className={clsx(
            'p-2.5 rounded-lg border flex flex-col justify-between transition-colors',
            isRpmAbnormal
              ? 'bg-blue-50 dark:bg-blue-950/50 border-blue-300 dark:border-blue-800 text-blue-700 dark:text-blue-300'
              : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700/60 text-slate-700 dark:text-slate-200'
          )}
        >
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-1">
            <span className="flex items-center gap-1">
              <Gauge className="w-3.5 h-3.5 text-emerald-500" /> Speed
            </span>
            <span className="text-[10px]">RPM</span>
          </div>
          <div className="text-sm font-bold tracking-tight">
            {latestReading ? `${rpm}` : '--'}
          </div>
        </div>
      </div>

      {/* ML Predictive Health & RUL Banner */}
      {healthPrediction && (
        <div
          className={clsx(
            'p-2.5 rounded-lg border text-xs space-y-1',
            healthPrediction.anomaly_status === 'CRITICAL'
              ? 'bg-red-50 dark:bg-red-950/50 border-red-300 dark:border-red-800 text-red-700 dark:text-red-300'
              : healthPrediction.anomaly_status === 'DEGRADING'
              ? 'bg-amber-50 dark:bg-amber-950/50 border-amber-300 dark:border-amber-800 text-amber-700 dark:text-amber-300'
              : 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/70 text-emerald-700 dark:text-emerald-300'
          )}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold flex items-center gap-1.5">
              {healthPrediction.anomaly_status === 'NORMAL' ? (
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
              )}
              ML Health: {healthPrediction.health_score.toFixed(1)}% ({healthPrediction.anomaly_status})
            </span>

            {healthPrediction.predicted_failure_hours !== null && (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold px-1.5 py-0.5 rounded bg-white/70 dark:bg-slate-900/70">
                <Clock className="w-3 h-3" />
                RUL ~{healthPrediction.predicted_failure_hours.toFixed(2)}h
              </span>
            )}
          </div>
          {healthPrediction.anomaly_status !== 'NORMAL' && healthPrediction.top_concern && (
            <p className="text-[11px] leading-snug opacity-90">{healthPrediction.top_concern}</p>
          )}
        </div>
      )}

      {/* Mini Recharts Telemetry Sparkline */}
      {readings.length > 1 && (
        <div className="bg-slate-50 dark:bg-slate-900/60 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1 flex items-center justify-between">
            <span>Real-time Telemetry Sparkline</span>
            <span className="text-[10px] text-slate-400">Last {readings.length} ticks</span>
          </div>
          <div className="h-14 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={readings}>
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0f172a',
                    borderColor: '#334155',
                    borderRadius: '0.375rem',
                    fontSize: '11px',
                    color: '#fff',
                  }}
                  formatter={(value: any, name: any) => [
                    String(name) === 'temperature' ? `${value}°C` : String(name) === 'vibration' ? `${value} mm/s` : `${value} RPM`,
                    String(name).charAt(0).toUpperCase() + String(name).slice(1),
                  ]}
                  labelFormatter={() => ''}
                />
                <Line
                  type="monotone"
                  dataKey="temperature"
                  stroke="#ef4444"
                  strokeWidth={1.5}
                  dot={false}
                  isAnimationActive={false}
                />
                <Line
                  type="monotone"
                  dataKey="vibration"
                  stroke="#f59e0b"
                  strokeWidth={1.5}
                  dot={false}
                  isAnimationActive={false}
                />
                <Line
                  type="monotone"
                  dataKey="rpm"
                  stroke="#10b981"
                  strokeWidth={1.5}
                  dot={false}
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </div>
  );
};
