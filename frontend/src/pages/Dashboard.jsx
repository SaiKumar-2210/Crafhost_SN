import { useNavigate, useLocation } from 'react-router-dom'
import Sidebar from '../components/layout/Sidebar'
import StatsGrid from '../components/dashboard/StatsGrid'
import ServerCard from '../components/dashboard/ServerCard'
import BackupsSection from '../components/dashboard/BackupsSection'
import { Search, Bell, Power } from 'lucide-react'
import { useApp } from '../context/AppContext'
import './Dashboard.css'

export default function Dashboard() {
  const navigate = useNavigate()
  const location = useLocation()
  const { user, servers, instanceInfo, stopInstance } = useApp()
  
  const showBackups = location.hash === '#backups'

  const handleStopInstance = async () => {
    const ok = window.confirm(
      'Stop the AWS instance?\n\n' +
      '• Panel and all Minecraft servers go offline\n' +
      '• No compute charges while stopped (EBS disk still bills a little)\n' +
      '• Start again from AWS Console → EC2 → Instances → Start\n' +
      '• Public IP may change — panel shows the new one after restart'
    )
    if (!ok) return
    const res = await stopInstance()
    if (res.error) {
      alert(res.error)
      return
    }
    alert(res.message || 'Instance stopping… panel will go offline shortly.')
  }

  return (
    <div className="dashboard-layout">
      <Sidebar />
      <div className="dashboard-main">
        {/* Topbar */}
        <header className="dashboard-header">
          <div className="search-bar hide-mobile">
            <Search size={18} className="search-icon" />
            <input type="text" className="search-input" placeholder="Search servers..." />
          </div>
          
          <div className="header-actions">
            {instanceInfo?.isAws && (
              <button
                type="button"
                className="btn-stop-instance"
                title="Stop AWS instance (stops billing)"
                onClick={handleStopInstance}
              >
                <Power size={16} />
                <span>Stop Instance</span>
              </button>
            )}
            <button className="btn-icon notification-btn">
              <Bell size={20} />
              <span className="notification-dot"></span>
            </button>
          </div>
        </header>

        {/* Main Content */}
        <div className="dashboard-content">
          <div className="dashboard-welcome">
            <h1 className="dashboard-title">Welcome back, {user?.name || 'Player'}</h1>
            <p className="dashboard-subtitle">Here's what's happening across your network today.</p>
          </div>

          <StatsGrid />

          <div className="dashboard-grid full-width">
            {showBackups ? (
              <BackupsSection />
            ) : (
              <div className="servers-section">
                <div className="section-header-compact">
                  <h2 className="section-title-sm">Active Servers</h2>
                  <button type="button" className="btn-link">View All</button>
                </div>
                <div className="servers-list">
                  {servers.map(server => (
                    <ServerCard key={server.id} server={server} />
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
