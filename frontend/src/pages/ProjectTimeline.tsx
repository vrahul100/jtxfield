import { useParams, useNavigate } from 'react-router-dom';
import { Layout } from '../components/Layout';
import { PageHeader } from '../components/PageHeader';
import { useAuth } from '../hooks/useAuth';
import { ProjectProgressReportView } from '../components/ProjectProgressReportView';
import { ProjectViewTabs } from '../components/ProjectViewTabs';
import { ArrowLeft, FolderKanban } from 'lucide-react';

export function ProjectTimeline() {
    const { id } = useParams<{ id: string }>();
    const navigate = useNavigate();
    useAuth();

    return (
        <Layout>
            <div className="w-full space-y-5">
                <PageHeader
                    icon={FolderKanban}
                    title="Site timeline & progress report"
                    subtitle="Chronological daily rollups, crew activity, and photographic evidence."
                    back={
                        <button
                            type="button"
                            onClick={() => navigate('/projects')}
                            className="btn-secondary btn-sm"
                        >
                            <ArrowLeft className="w-3.5 h-3.5" />
                            <span>Sites</span>
                        </button>
                    }
                />

                {id && <ProjectViewTabs projectId={id} />}

                <ProjectProgressReportView 
                    initialProjectId={id ? Number(id) : null}
                    onProjectChange={(newId) => {
                        navigate(`/projects/${newId}/timeline`, { replace: true });
                    }}
                />
            </div>
        </Layout>
    );
}
