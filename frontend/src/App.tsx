import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './hooks/useAuth';
import { DispatcherChatProvider } from './hooks/useDispatcherChat';
import { ToastProvider } from './lib/toast';
import { ConfirmProvider } from './lib/confirm';
import { Login } from './pages/Login';
import { CrewDesk } from './pages/CrewDesk';
import { Tickets } from './pages/Tickets';
import { Members } from './pages/Members';
import { Projects } from './pages/Projects';
import { Timesheets } from './pages/Timesheets';
import { Reports } from './pages/Reports';
import { Nodes } from './pages/Nodes';
import { Users } from './pages/Users';
import { Costs } from './pages/Costs';
import { Integrations } from './pages/Integrations';
import { COPackets } from './pages/COPackets';
import { TicketDetail } from './pages/TicketDetail';
import { RateCard } from './pages/RateCard';
import { ProjectCoordination } from './pages/ProjectCoordination';
import { ProjectTimeline } from './pages/ProjectTimeline';
import { LocationCheck } from './pages/LocationCheck';
import './index.css';

function ProtectedRoute({
    children,
    requiredRole,
}: {
    children: React.ReactNode;
    requiredRole?: 'SU';
}) {
    const { user, loading } = useAuth();

    if (loading) {
        return (
            <div className="min-h-screen flex items-center justify-center">
                <div className="text-gray-600">Loading...</div>
            </div>
        );
    }

    if (!user) {
        return <Navigate to="/login" replace />;
    }

    if (requiredRole && user.role !== requiredRole) {
        return <Navigate to="/crew" replace />;
    }

    return <>{children}</>;
}

function App() {
    return (
        <AuthProvider>
            <ToastProvider>
            <ConfirmProvider>
            <BrowserRouter>
                <DispatcherChatProvider>
                <Routes>
                    <Route path="/login" element={<Login />} />
                    <Route path="/loc/:token" element={<LocationCheck />} />
                    <Route path="/crew" element={<ProtectedRoute><CrewDesk /></ProtectedRoute>} />
                    <Route
                        path="/tickets"
                        element={
                            <ProtectedRoute>
                                <Tickets />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/members"
                        element={
                            <ProtectedRoute>
                                <Members />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/rate-card"
                        element={
                            <ProtectedRoute>
                                <RateCard />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/tickets/:id"
                        element={
                            <ProtectedRoute>
                                <TicketDetail />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/projects"
                        element={
                            <ProtectedRoute>
                                <Projects />
                            </ProtectedRoute>
                        }
                    />
                    <Route path="/projects/:id/coordination" element={<ProtectedRoute><ProjectCoordination /></ProtectedRoute>} />
                    <Route
                        path="/projects/:id/timeline"
                        element={
                            <ProtectedRoute>
                                <ProjectTimeline />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/timesheets"
                        element={
                            <ProtectedRoute>
                                <Timesheets />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/reports"
                        element={
                            <ProtectedRoute>
                                <Reports />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/nodes"
                        element={
                            <ProtectedRoute requiredRole="SU">
                                <Nodes />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/users"
                        element={
                            <ProtectedRoute requiredRole="SU">
                                <Users />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/costs"
                        element={
                            <ProtectedRoute requiredRole="SU">
                                <Costs />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/integrations"
                        element={
                            <ProtectedRoute>
                                <Integrations />
                            </ProtectedRoute>
                        }
                    />
                    <Route
                        path="/copackets"
                        element={
                            <ProtectedRoute>
                                <COPackets />
                            </ProtectedRoute>
                        }
                    />
                    <Route path="/" element={<Navigate to="/crew" replace />} />
                    <Route path="*" element={<Navigate to="/crew" replace />} />
                </Routes>
                </DispatcherChatProvider>
            </BrowserRouter>
            </ConfirmProvider>
            </ToastProvider>
        </AuthProvider>
    );
}

export default App;
