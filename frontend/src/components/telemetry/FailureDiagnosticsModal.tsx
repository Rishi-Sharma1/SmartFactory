import React, { useState } from 'react';
import { X, Cpu, Upload, AlertTriangle, CheckCircle2, Sparkles } from 'lucide-react';
import clsx from 'clsx';
import { telemetryApi, type TabularDiagnosticInput } from '../../lib/api';

interface DiagnosticResult {
  machine_id: string;
  failure_probability: number;
  predicted_failure: boolean;
  risk_tier: 'LOW' | 'MEDIUM' | 'HIGH' | string;
  predicted_failure_mode: string;
  mode_probabilities: Record<string, number>;
  derived_metrics: {
    temp_diff_k: number;
    power_w: number;
    torque_tool_interaction: number;
  };
  recommended_action: string;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

const PRESETS: Record<string, TabularDiagnosticInput> = {
  Healthy: {
    machine_id: 'CNC-M-101',
    type: 'M',
    air_temp_k: 300.0,
    process_temp_k: 310.2,
    rot_speed_rpm: 1550,
    torque_nm: 38.5,
    tool_wear_min: 95,
  },
  'Heat Risk': {
    machine_id: 'CNC-L-204',
    type: 'L',
    air_temp_k: 302.8,
    process_temp_k: 310.6,
    rot_speed_rpm: 1320,
    torque_nm: 46.0,
    tool_wear_min: 110,
  },
  'Overstrain Risk': {
    machine_id: 'CNC-L-309',
    type: 'L',
    air_temp_k: 300.5,
    process_temp_k: 310.8,
    rot_speed_rpm: 1340,
    torque_nm: 62.5,
    tool_wear_min: 215,
  },
  'Tool Wear': {
    machine_id: 'CNC-H-412',
    type: 'H',
    air_temp_k: 299.8,
    process_temp_k: 310.0,
    rot_speed_rpm: 1490,
    torque_nm: 41.0,
    tool_wear_min: 238,
  },
};

const parseCsvDiagnostics = (csvText: string): TabularDiagnosticInput[] => {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const idx = (names: string[]) => headers.findIndex((h) => names.includes(h));

  const idIdx = idx(['machine_id', 'product id', 'udi']);
  const typeIdx = idx(['type']);
  const airIdx = idx(['air_temp_k', 'airtemp_k', 'air temperature [k]']);
  const procIdx = idx(['process_temp_k', 'processtemp_k', 'process temperature [k]']);
  const rpmIdx = idx(['rot_speed_rpm', 'rotspeed_rpm', 'rotational speed [rpm]']);
  const torqueIdx = idx(['torque_nm', 'torque [nm]']);
  const wearIdx = idx(['tool_wear_min', 'toolwear_min', 'tool wear [min]']);

  if ([airIdx, procIdx, rpmIdx, torqueIdx, wearIdx].some((i) => i === -1)) {
    throw new Error(
      'CSV must include AirTemp_K, ProcessTemp_K, RotSpeed_rpm, Torque_Nm, and ToolWear_min columns.'
    );
  }

  return lines.slice(1, 101).map((line, rowIdx) => {
    const cols = line.split(',').map((c) => c.trim());
    const rawType = (typeIdx !== -1 ? cols[typeIdx] : 'M').toUpperCase();
    const type: 'L' | 'M' | 'H' = rawType === 'L' || rawType === 'H' ? rawType : 'M';
    return {
      machine_id: idIdx !== -1 && cols[idIdx] ? cols[idIdx] : `CSV-Row-${rowIdx + 1}`,
      type,
      air_temp_k: Number(cols[airIdx]),
      process_temp_k: Number(cols[procIdx]),
      rot_speed_rpm: Number(cols[rpmIdx]),
      torque_nm: Number(cols[torqueIdx]),
      tool_wear_min: Number(cols[wearIdx]),
    };
  });
};

export const FailureDiagnosticsModal: React.FC<Props> = ({ isOpen, onClose }) => {
  const [form, setForm] = useState<TabularDiagnosticInput>(PRESETS.Healthy);
  const [results, setResults] = useState<DiagnosticResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!isOpen) return null;

  const runDiagnosis = async (records: TabularDiagnosticInput[]) => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const resp = await telemetryApi.diagnoseFailureMode(records);
      setResults(resp.data?.results || []);
    } catch (err: any) {
      setErrorMsg(err?.response?.data?.error || err?.message || 'Failed to run failure mode diagnosis');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    runDiagnosis([form]);
  };

  const handleCsvUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseCsvDiagnostics(text);
      if (parsed.length === 0) {
        setErrorMsg('No data rows found in CSV.');
        return;
      }
      await runDiagnosis(parsed);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not parse CSV file.');
    } finally {
      e.target.value = '';
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl max-w-2xl w-full p-6 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <Cpu className="w-5 h-5 text-indigo-500" />
            <div>
              <h3 className="font-semibold text-slate-900 dark:text-white text-base">
                Failure Mode Root-Cause Diagnostics (Model 2)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Predicts failure probability and physical root cause (HDF, PWF, OSF, TWF).
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
            aria-label="Close diagnostics modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Quick Scenario Presets + CSV Batch Upload */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-slate-500 dark:text-slate-400 mr-1">Presets:</span>
            {Object.entries(PRESETS).map(([label, preset]) => (
              <button
                key={label}
                type="button"
                onClick={() => setForm(preset)}
                className="px-2.5 py-1 rounded text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200"
              >
                {label}
              </button>
            ))}
          </div>

          <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 cursor-pointer hover:bg-indigo-100 dark:hover:bg-indigo-900/60">
            <Upload className="w-3.5 h-3.5" />
            <span>Batch CSV (up to 100 rows)</span>
            <input type="file" accept=".csv" onChange={handleCsvUpload} className="hidden" />
          </label>
        </div>

        <form onSubmit={handleSubmit} className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
          <div>
            <label className="block text-slate-500 dark:text-slate-400 mb-1">Machine ID</label>
            <input
              type="text"
              value={form.machine_id}
              onChange={(e) => setForm({ ...form, machine_id: e.target.value })}
              className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white"
            />
          </div>
          <div>
            <label className="block text-slate-500 dark:text-slate-400 mb-1">Quality Tier (Type)</label>
            <select
              value={form.type}
              onChange={(e) => setForm({ ...form, type: e.target.value as 'L' | 'M' | 'H' })}
              className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white"
            >
              <option value="L">L (Low)</option>
              <option value="M">M (Medium)</option>
              <option value="H">H (High)</option>
            </select>
          </div>
          <div>
            <label className="block text-slate-500 dark:text-slate-400 mb-1">Air Temp (K)</label>
            <input
              type="number"
              step="0.1"
              value={form.air_temp_k}
              onChange={(e) => setForm({ ...form, air_temp_k: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white"
            />
          </div>
          <div>
            <label className="block text-slate-500 dark:text-slate-400 mb-1">Process Temp (K)</label>
            <input
              type="number"
              step="0.1"
              value={form.process_temp_k}
              onChange={(e) => setForm({ ...form, process_temp_k: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white"
            />
          </div>
          <div>
            <label className="block text-slate-500 dark:text-slate-400 mb-1">Speed (RPM)</label>
            <input
              type="number"
              step="1"
              value={form.rot_speed_rpm}
              onChange={(e) => setForm({ ...form, rot_speed_rpm: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white"
            />
          </div>
          <div>
            <label className="block text-slate-500 dark:text-slate-400 mb-1">Torque (Nm)</label>
            <input
              type="number"
              step="0.1"
              value={form.torque_nm}
              onChange={(e) => setForm({ ...form, torque_nm: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white"
            />
          </div>
          <div>
            <label className="block text-slate-500 dark:text-slate-400 mb-1">Tool Wear (min)</label>
            <input
              type="number"
              step="1"
              min="0"
              value={form.tool_wear_min}
              onChange={(e) => setForm({ ...form, tool_wear_min: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white"
            />
          </div>
          <div className="col-span-2 flex items-end justify-end">
            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{loading ? 'Scoring...' : 'Run Failure Diagnosis'}</span>
            </button>
          </div>
        </form>

        {errorMsg && (
          <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300">
            {errorMsg}
          </div>
        )}

        {results.length > 0 && (
          <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
            {results.map((r, idx) => (
              <div
                key={`${r.machine_id}-${idx}`}
                className={clsx(
                  'p-3.5 rounded-lg border text-xs space-y-2',
                  r.risk_tier === 'HIGH'
                    ? 'bg-red-50/70 dark:bg-red-950/40 border-red-300 dark:border-red-800'
                    : r.risk_tier === 'MEDIUM'
                    ? 'bg-amber-50/70 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800'
                    : 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800'
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                    {r.risk_tier === 'LOW' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-amber-500" />
                    )}
                    {r.machine_id}: {r.predicted_failure_mode}
                  </span>
                  <span className="font-mono font-semibold">
                    Risk {(r.failure_probability * 100).toFixed(1)}% ({r.risk_tier})
                  </span>
                </div>

                <p className="text-slate-700 dark:text-slate-300">{r.recommended_action}</p>

                <div className="flex flex-wrap gap-3 text-[11px] text-slate-500 dark:text-slate-400">
                  <span>ΔT: {r.derived_metrics.temp_diff_k} K</span>
                  <span>Power: {r.derived_metrics.power_w} W</span>
                  <span>Torque×Wear: {r.derived_metrics.torque_tool_interaction}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
