import { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { telemetryApi } from '../lib/api';
import { socket } from '../lib/socket';

export interface TelemetryReading {
  id?: string;
  machineId: string;
  temperature: number;
  vibration: number;
  rpm: number;
  state?: string;
  timestamp: string;
}

export interface MachineHealthPrediction {
  machine_id: string;
  health_score: number;
  anomaly_status: 'NORMAL' | 'DEGRADING' | 'CRITICAL' | string;
  predicted_failure_hours: number | null;
  drift_factors: Record<string, string>;
  top_concern: string;
  model_used: string;
  updatedAt?: string;
}

export const useTelemetryData = (machineId: string) => {
  const [liveReadings, setLiveReadings] = useState<TelemetryReading[]>([]);
  const [lastReadingTime, setLastReadingTime] = useState<number | null>(null);
  const [isStale, setIsStale] = useState<boolean>(false);
  const [healthPrediction, setHealthPrediction] = useState<MachineHealthPrediction | null>(null);

  // Initial fetch of recent telemetry history (with fallback polling if socket is disconnected)
  const { data: initialData, isLoading, error } = useQuery({
    queryKey: ['telemetry', machineId],
    queryFn: async () => {
      const response = await telemetryApi.getMachineTelemetry(machineId, 30);
      return response.data?.readings || [];
    },
    enabled: Boolean(machineId),
    staleTime: 1000 * 10,
    refetchInterval: () => (socket.connected ? false : 10000),
  });

  // Initial fetch of ML predictive health status
  const { data: initialHealth } = useQuery({
    queryKey: ['telemetry-health', machineId],
    queryFn: async () => {
      const response = await telemetryApi.getMachineHealth(machineId);
      return (response.data?.prediction as MachineHealthPrediction | null) ?? null;
    },
    enabled: Boolean(machineId),
    staleTime: 1000 * 25,
    refetchInterval: 30000,
    retry: false,
  });

  // Load initial data into live state
  useEffect(() => {
    if (initialData && initialData.length > 0) {
      setLiveReadings(initialData);
      const latestTs = new Date(initialData[initialData.length - 1].timestamp).getTime();
      setLastReadingTime(latestTs);
      setIsStale(Date.now() - latestTs > 30000);
    }
  }, [initialData]);

  useEffect(() => {
    if (initialHealth) {
      setHealthPrediction(initialHealth);
    }
  }, [initialHealth]);

  // Socket.IO real-time listeners for incoming readings and ML health updates
  useEffect(() => {
    if (!machineId) return;

    const handleTelemetryReading = (eventData: any) => {
      if (eventData.machineId === machineId) {
        const newReading: TelemetryReading = {
          machineId: eventData.machineId,
          temperature: Number(eventData.temp ?? eventData.temperature ?? 0),
          vibration: Number(eventData.vib ?? eventData.vibration ?? 0),
          rpm: Number(eventData.rpm ?? 0),
          state: eventData.state,
          timestamp: eventData.timestamp || new Date().toISOString(),
        };

        const now = Date.now();
        setLastReadingTime(now);
        setIsStale(false);

        setLiveReadings((prev) => {
          const updated = [...prev, newReading];
          return updated.slice(-30); // Keep last 30 readings in buffer for sparkline
        });
      }
    };

    const handleHealthUpdate = (eventData: MachineHealthPrediction) => {
      if (eventData?.machine_id === machineId) {
        setHealthPrediction(eventData);
      }
    };

    socket.on('telemetry:reading', handleTelemetryReading);
    socket.on('machine:health_update', handleHealthUpdate);

    return () => {
      socket.off('telemetry:reading', handleTelemetryReading);
      socket.off('machine:health_update', handleHealthUpdate);
    };
  }, [machineId]);

  // Heartbeat check for stale signal (> 30 seconds without reading)
  useEffect(() => {
    const interval = setInterval(() => {
      if (lastReadingTime && Date.now() - lastReadingTime > 30000) {
        setIsStale(true);
      }
    }, 5000);

    return () => clearInterval(interval);
  }, [lastReadingTime]);

  const latestReading = liveReadings.length > 0 ? liveReadings[liveReadings.length - 1] : null;

  return {
    readings: liveReadings,
    latestReading,
    healthPrediction,
    isStale,
    isLoading,
    error,
  };
};
