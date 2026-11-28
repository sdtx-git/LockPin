import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@ui/design-system/global.css';
import { ToastProvider, useToast } from '@ui/components/organisms';
import { ThemeProvider } from '@ui/contexts/ThemeContext';
import { LoginScreen } from '@apps/desktop/login';
import { VaultScreen } from '@apps/desktop/vault';
import { saveVault, vaultExists } from '@core/vault/storage';
import type { VaultData } from '@core/vault/types';
import { useAutoLock } from '@apps/desktop/hooks/useAutoLock';
import { useLanSync } from '@apps/desktop/hooks/useLanSync';
import { wipeBuffer } from '@core/crypto/encryption';
import { AUTO_LOCK_TIMEOUT } from '@shared/constants';
import { HybridClock } from '@core/sync/hlc';
import { latestRev, stampRevisions } from '@core/sync/merge';

function deviceId(): string {
  const key = 'lockpin-device-id';
  let id = localStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(key, id);
  }
  return id;
}

function App() {
  const [masterPassword, setMasterPassword] = useState<string | null>(null);
  const [vault,          setVault]          = useState<VaultData | null>(null);
  const [vaultId,        setVaultId]        = useState<string | null>(null);
  const [hasVault,       setHasVault]       = useState<boolean | null>(null);
  const passwordRef = useRef<string | null>(null);
  const extendRef = useRef(false);
  const vaultRef = useRef<VaultData | null>(null);
  const clockRef = useRef<HybridClock | null>(null);
  const { addToast } = useToast();

  useEffect(() => {
    vaultExists().then(setHasVault, () => setHasVault(false));
  }, []);

  const handleLock = useCallback(() => {
    if (passwordRef.current) {
      const buf = new TextEncoder().encode(passwordRef.current);
      wipeBuffer(buf);
    }
    passwordRef.current = null;
    vaultRef.current = null;
    clockRef.current = null;
    setMasterPassword(null);
    setVault(null);
    setVaultId(null);
  }, []);

  const autoLockEnabled = masterPassword !== null;

  useAutoLock({
    timeout: AUTO_LOCK_TIMEOUT,
    onLock: handleLock,
    enabled: autoLockEnabled,
    onWarning: () => {
      if (extendRef.current) { extendRef.current = false; return; }
      addToast({
        type: 'warning',
        title: 'Bloqueio automático em 30s',
        description: 'Toque em qualquer tecla ou movimento do mouse para estender',
        duration: 8000,
      });
    },
  });

  // Grava em fila: um save por vez e só o estado mais recente (evita gravação fora de ordem)
  const pendingRef = useRef<VaultData | null>(null);
  const savingRef = useRef(false);

  const flushSaves = useCallback(async (password: string, id: string) => {
    if (savingRef.current) return;
    savingRef.current = true;
    try {
      while (pendingRef.current) {
        const next = pendingRef.current;
        pendingRef.current = null;
        await saveVault(next, password, id).catch(() => {
          addToast({ type: 'error', title: 'Não foi possível salvar', description: 'A alteração será gravada na próxima mudança.' });
        });
      }
    } finally {
      savingRef.current = false;
    }
  }, [addToast]);

  const handleLoginSuccess = useCallback((password: string, vaultData: VaultData, id: string) => {
    const clock = new HybridClock(deviceId(), latestRev(vaultData));
    const stamped = stampRevisions(null, vaultData, clock);
    clockRef.current = clock;
    vaultRef.current = stamped;
    passwordRef.current = password;
    setMasterPassword(password);
    setVault(stamped);
    setVaultId(id);
    setHasVault(true);
    if (stamped !== vaultData) {
      pendingRef.current = stamped;
      flushSaves(password, id);
    }
  }, [flushSaves]);

  const handleVaultChange = useCallback((newVault: VaultData) => {
    const stamped = clockRef.current ? stampRevisions(vaultRef.current, newVault, clockRef.current) : newVault;
    vaultRef.current = stamped;
    setVault(stamped);
    if (masterPassword && vaultId) {
      pendingRef.current = stamped;
      flushSaves(masterPassword, vaultId);
    }
  }, [masterPassword, vaultId, flushSaves]);

  const handleLogout = useCallback(() => {
    if (passwordRef.current) {
      const buf = new TextEncoder().encode(passwordRef.current);
      wipeBuffer(buf);
    }
    passwordRef.current = null;
    vaultRef.current = null;
    clockRef.current = null;
    setMasterPassword(null);
    setVault(null);
    setVaultId(null);
  }, []);

  const getVault = useCallback(() => vaultRef.current, []);
  const getClock = useCallback(() => clockRef.current, []);
  const sync = useLanSync({
    vault, vaultId, password: masterPassword, deviceId, getVault, getClock,
    onRemote: handleVaultChange, notify: addToast,
  });

  if (!masterPassword || !vault) {
    if (hasVault === null) return null;
    return (
      <LoginScreen
        onLoginSuccess={handleLoginSuccess}
        hasExistingVault={hasVault}
      />
    );
  }

  return (
    <VaultScreen
      vault={vault}
      onVaultChange={handleVaultChange}
      masterPassword={masterPassword}
      onLogout={handleLogout}
      sync={sync}
    />
  );
}

const root = createRoot(document.getElementById('root')!);
root.render(
  <ThemeProvider>
    <ToastProvider>
      <App />
    </ToastProvider>
  </ThemeProvider>
);
