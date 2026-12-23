// ============================================================================
// UpdateNotifier — popup alert when server has a newer version.
// ============================================================================

import { useEffect, useState } from 'react';
import { checkForUpdate } from '../services/updateChecker';

export default function UpdateNotifier(): JSX.Element | null {
  const [updateInfo, setUpdateInfo] = useState<{
    available: boolean;
    currentVersion: string;
    serverVersion: string;
  } | null>(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const info = await checkForUpdate();
      if (!cancelled && info) {
        setUpdateInfo(info);
      }
      setChecked(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!checked || !updateInfo?.available) return null;

  return (
    <div className="fixed top-4 left-4 z-50 max-w-sm rounded-lg border border-amber-300 bg-amber-50 p-4 shadow-lg">
      <div className="flex items-start gap-3">
        <span className="text-2xl">🔔</span>
        <div className="flex-1">
          <h3 className="text-sm font-bold text-amber-900">Server update available</h3>
          <p className="text-xs text-amber-800 mt-1">
            Current: {updateInfo.currentVersion}&nbsp;→&nbsp;Server: {updateInfo.serverVersion}
          </p>
          <p className="text-xs text-amber-700 mt-2">
            Please restart the server to pick up the latest version.
          </p>
        </div>
        <button
          onClick={() => setUpdateInfo(null)}
          className="text-amber-600 hover:text-amber-800 underline"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
