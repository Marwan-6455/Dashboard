import React, { useState, useEffect } from 'react';
import {
  GitCommit,
  FileText,
  Terminal,
  RefreshCw
} from 'lucide-react';
import { apiRequest } from '../api/client.js';

export const IntegrationsPage: React.FC = () => {
  const [uvcsStatus, setUvcsStatus] = useState<any>(null);
  const [isTestingUVCS, setIsTestingUVCS] = useState(false);
  const [uvcsTestResult, setUvcsTestResult] = useState<any>(null);

  const fetchIntegrations = async () => {
    try {
      const uvcsRes = await apiRequest('/api/integrations/uvcs/status');
      setUvcsStatus(uvcsRes.uvcs);
    } catch (err) {
      console.error('Failed to load integrations:', err);
    }
  };

  useEffect(() => {
    fetchIntegrations();
  }, []);

  const handleTestUVCS = async () => {
    setIsTestingUVCS(true);
    setUvcsTestResult(null);
    try {
      const res = await apiRequest('/api/integrations/uvcs/test', { method: 'POST' });
      setUvcsTestResult(res.result);
    } catch (err: any) {
      setUvcsTestResult({ status: 'error', message: err.message });
    } finally {
      setIsTestingUVCS(false);
    }
  };

  return (
    <div className="page-wrapper">
      <div className="page-header">
        <div className="page-title-group">
          <h1>Cindermarch Studio // External Integrations</h1>
          <p>Unity Version Control (Plastic SCM) and UTF CI test ingestion.</p>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: '24px' }}>
        {/* UVCS Provider Card */}
        <div className="card">
          <div className="card-header">
            <div className="card-title">
              <GitCommit size={18} color="var(--accent-orange)" />
              <span>Unity Version Control (Plastic SCM)</span>
            </div>
            <span className="badge badge-ready-for-review">
              {uvcsStatus?.status === 'manual_mode' ? 'MANUAL MODE' : 'NOT CONNECTED'}
            </span>
          </div>

          <div style={{ fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '16px' }}>
            The studio uses Unity Version Control. Operating in <strong>manual changeset mode</strong>. Changeset references are linked by developers to provide verifiable commit history.
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '12.5px', marginBottom: '20px' }}>
            <div>
              <span style={{ color: 'var(--text-secondary)' }}>Target Repository:</span>{' '}
              <strong className="mono">Terminal6-Main@cindermarch</strong>
            </div>
            <div>
              <span style={{ color: 'var(--text-secondary)' }}>Server Endpoint:</span>{' '}
              <span className="mono">https://cloud.plasticscm.com</span>
            </div>
            <div>
              <span style={{ color: 'var(--text-secondary)' }}>Provider Interface:</span>{' '}
              <span className="mono">ManualUVCSProvider (IUVCSProvider)</span>
            </div>
          </div>

          {uvcsTestResult && (
            <div
              className={`alert ${uvcsTestResult.status === 'connected_and_verified' ? 'alert-success' : 'alert-warning'}`}
              style={{ fontSize: '12px' }}
            >
              <div>
                <strong>Connection Test Result:</strong> {uvcsTestResult.message}
                {uvcsTestResult.errorDetail && (
                  <div style={{ marginTop: '4px', color: 'var(--text-secondary)' }}>
                    {uvcsTestResult.errorDetail}
                  </div>
                )}
              </div>
            </div>
          )}

          <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: '16px' }}>
            <button
              className="btn btn-secondary btn-sm"
              onClick={handleTestUVCS}
              disabled={isTestingUVCS}
            >
              <RefreshCw size={14} className={isTestingUVCS ? 'spin' : ''} />
              {isTestingUVCS ? 'Testing Provider...' : 'Test UVCS Connection'}
            </button>
          </div>
        </div>

        {/* Unity Test Framework Ingestion */}
        <div className="card">
          <div className="card-header">
            <div className="card-title">
              <FileText size={18} color="var(--status-complete)" />
              <span>Unity Test Framework / CI Ingestion</span>
            </div>
            <span className="badge badge-verified-complete">API READY</span>
          </div>

          <div style={{ fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '14px' }}>
            Automated ingestion endpoint ready to receive UTF test runner results from local batchmode runs or CI build jobs.
          </div>

          <div style={{ backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)', padding: '12px', borderRadius: 'var(--radius-sm)', marginBottom: '16px' }}>
            <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginBottom: '4px', textTransform: 'uppercase' }}>
              INGESTION ENDPOINT:
            </div>
            <div className="mono" style={{ fontSize: '12px', color: 'var(--accent-orange)' }}>
              POST /api/integrations/unity-test-report
            </div>

            <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '8px', marginBottom: '4px', textTransform: 'uppercase' }}>
              HEADER AUTHENTICATION:
            </div>
            <div className="mono" style={{ fontSize: '12px', color: 'var(--text-white)' }}>
              x-api-key: cm-test-ingest-token-t6-dev
            </div>
          </div>

          <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
            <strong>Sample UTF Batchmode Execution:</strong>
            <pre
              className="mono"
              style={{
                backgroundColor: 'var(--bg-black)',
                padding: '10px',
                borderRadius: 'var(--radius-sm)',
                marginTop: '6px',
                fontSize: '11px',
                overflowX: 'auto',
                border: '1px solid var(--border-subtle)'
              }}
            >
{`Unity.exe -batchmode -runTests -testResults results.xml \\
  -projectPath . -testPlatform PlayMode`}
            </pre>
          </div>
        </div>

        {/* Future Unity Editor Extension */}
        <div className="card">
          <div className="card-header">
            <div className="card-title">
              <Terminal size={18} color="var(--text-white)" />
              <span>Future Unity Editor Extension (C#)</span>
            </div>
            <span className="badge badge-backlog">FUTURE INTEGRATION</span>
          </div>

          <div style={{ fontSize: '13px', color: 'var(--text-secondary)', lineHeight: '1.6' }}>
            A planned custom C# Unity EditorWindow extension will allow Cindermarch Studio developers and team managers to review assigned tasks, inspect completion gates, and attach changesets directly from inside Unity 6 without switching windows.
          </div>

          <div style={{ marginTop: '16px', fontSize: '12px', color: 'var(--text-muted)' }}>
            Status: Architecture prepared. REST endpoints ready for authentication tokens. Editor script to be implemented after dashboard stabilization.
          </div>
        </div>
      </div>
    </div>
  );
};
