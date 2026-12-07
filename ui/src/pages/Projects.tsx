import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Project, ProjectCategory } from "@paperclipai/shared";
import { projectsApi } from "../api/projects";
import { projectAccessApi } from "../api/project-access";
import { accessApi } from "../api/access";
import { queryKeys } from "../lib/queryKeys";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { EntityRow } from "../components/EntityRow";
import { NavigationPinButton } from "../components/NavigationPinButton";
import { useCoordinatorWorkspaceEnabled } from "../hooks/useCoordinatorWorkspaceEnabled";
import { projectPinKey, usePinnedNavigation } from "../hooks/usePinnedNavigation";
import { ProjectTile } from "../components/ProjectTile";
import { StatusBadge } from "../components/StatusBadge";
import { MembershipAction } from "../components/MembershipAction";
import { StarToggle } from "../components/StarToggle";
import { ArtifactEmptyGraphic } from "@/components/artifacts/v1/ArtifactEmptyGraphic";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { ManageCategoriesDialog } from "../components/ManageCategoriesDialog";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { formatDate, formatNumber, formatProjectBudget, projectUrl } from "../lib/utils";
import {
  isStarred,
  resourceMembershipState,
  useResourceMembershipMutation,
  useResourceMemberships,
} from "../hooks/useResourceMemberships";
import { Button } from "@/components/ui/button";
import { ProjectsToolbar, type ProjectSortField, type ProjectSortDir } from "@/components/ProjectsToolbar";
import { Hexagon, Lock, Tags } from "lucide-react";
import { Card } from "@/components/ui/card";
import { companyProjectsQuery } from "@/lib/company-projects-query";

function compareProjectNames(left: Project, right: Project) {
  const nameDiff = left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
  return nameDiff !== 0 ? nameDiff : left.id.localeCompare(right.id);
}

function projectTime(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function compareOptionalTime(
  left: Date | string | null | undefined,
  right: Date | string | null | undefined,
  sortDir: ProjectSortDir,
) {
  const leftTime = projectTime(left);
  const rightTime = projectTime(right);
  if (leftTime === null && rightTime === null) return 0;
  if (leftTime === null) return 1;
  if (rightTime === null) return -1;
  return sortDir === "asc" ? leftTime - rightTime : rightTime - leftTime;
}

function groupProjectsByCategory(
  projectsInSection: Project[],
  categories: ProjectCategory[],
): Array<{ key: string; label: string; projects: Project[] }> {
  const knownCategoryIds = new Set(categories.map((category) => category.id));
  const byCategory = new Map<string, Project[]>();
  const uncategorized: Project[] = [];

  for (const project of projectsInSection) {
    if (project.categoryId && knownCategoryIds.has(project.categoryId)) {
      const bucket = byCategory.get(project.categoryId) ?? [];
      bucket.push(project);
      byCategory.set(project.categoryId, bucket);
    } else {
      uncategorized.push(project);
    }
  }

  const groups = [...categories]
    .sort((left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name))
    .map((category) => ({
      key: category.id,
      label: category.name,
      projects: byCategory.get(category.id) ?? [],
    }))
    .filter((group) => group.projects.length > 0);

  if (uncategorized.length > 0) {
    groups.push({ key: "uncategorized", label: "Uncategorized", projects: uncategorized });
  }

  return groups;
}

function sortProjects(projects: Project[], sortField: ProjectSortField, sortDir: ProjectSortDir) {
  return [...projects].sort((left, right) => {
    let comparison = 0;
    if (sortField === "name") {
      comparison = compareProjectNames(left, right);
      return sortDir === "asc" ? comparison : -comparison;
    }

    if (sortField === "updated") comparison = compareOptionalTime(left.updatedAt, right.updatedAt, sortDir);
    else if (sortField === "created") comparison = compareOptionalTime(left.createdAt, right.createdAt, sortDir);
    else comparison = compareOptionalTime(left.targetDate, right.targetDate, sortDir);

    if (comparison === 0) comparison = compareProjectNames(left, right);
    return comparison;
  });
}

export function Projects() {
  const { selectedCompanyId } = useCompany();
  const workspace = useCoordinatorWorkspaceEnabled();
  const pins = usePinnedNavigation(workspace.enabled && workspace.loaded ? workspace.userId : null);
  const { openNewProject } = useDialogActions();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [query, setQuery] = useState("");
  const [sortField, setSortField] = useState<ProjectSortField>("name");
  const [sortDir, setSortDir] = useState<ProjectSortDir>("asc");
  const [manageCategoriesOpen, setManageCategoriesOpen] = useState(false);

  useEffect(() => {
    setBreadcrumbs([{ label: "Projects" }]);
  }, [setBreadcrumbs]);

  const projectsQuery = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const boardAccessQuery = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
  });
  const membership = boardAccessQuery.data?.memberships?.find((m) => m.companyId === selectedCompanyId);
  // Categories management is owner/admin-gated server-side (`assertBoardCompanyOwnerOrAdmin` in
  // project-access.ts) — the fetch below would 403 for anyone else, so it stays gated on the same check.
  const isCategoryAdmin =
    Boolean(boardAccessQuery.data?.isInstanceAdmin) ||
    membership?.membershipRole === "owner" ||
    membership?.membershipRole === "admin";
  const categoriesQuery = useQuery({
    queryKey: queryKeys.projectCategories.list(selectedCompanyId ?? ""),
    queryFn: () => projectAccessApi.listCategories(selectedCompanyId!),
    enabled: !!selectedCompanyId && isCategoryAdmin,
  });
  const categories = categoriesQuery.data ?? [];
  const { data: allProjects, isLoading } = projectsQuery;
  const projectsView = useQueryView(projectsQuery);
  const membershipsQuery = useResourceMemberships(selectedCompanyId);
  const membershipMutation = useResourceMembershipMutation(selectedCompanyId);
  const projects = useMemo(
    () => allProjects ?? [],
    [allProjects],
  );
  const sortedProjects = useMemo(
    () => {
      const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const matching = projects.filter(project => {
        const text = `${project.name} ${project.description ?? ""}`.toLocaleLowerCase();
        return words.every(word => text.includes(word));
      });
      return sortProjects(matching, sortField, sortDir);
    },
    [projects, query, sortDir, sortField],
  );
  const groupedProjects = useMemo(() => {
    const groups = {
      mine: [] as typeof sortedProjects,
      other: [] as typeof sortedProjects,
    };

    for (const project of sortedProjects) {
      const state = resourceMembershipState(membershipsQuery.data, "project", project.id);
      if (state === "left") groups.other.push(project);
      else groups.mine.push(project);
    }

    return groups;
  }, [membershipsQuery.data, sortedProjects]);

  const renderProjectRow = (project: Project) => {
    const state = resourceMembershipState(membershipsQuery.data, "project", project.id);
    const pending = membershipMutation.isPending &&
      membershipMutation.variables?.resourceType === "project" &&
      membershipMutation.variables.resourceId === project.id;
    const starPending = pending && membershipMutation.variables?.starred !== undefined;
    const joinLeavePending = pending && membershipMutation.variables?.starred === undefined;
    const starred = isStarred(membershipsQuery.data, "project", project.id);
    return (
      <EntityRow
        key={project.id}
        leading={<ProjectTile color={project.color ?? null} icon={project.icon ?? null} size="sm" />}
        title={project.name}
        subtitle={project.description?.trim() || undefined}
        to={projectUrl(project)}
        className={state === "left" ? "group min-h-14 text-foreground/55" : "group min-h-14"}
        trailing={
          <div className="flex items-center gap-3">
            {project.visibility === "private" ? <Lock className="size-4 shrink-0 text-muted-foreground" aria-label="Private project" /> : null}
            <span
              className="hidden text-xs text-muted-foreground tabular-nums sm:inline"
              title={`${formatNumber(project.taskCount ?? 0)} task${(project.taskCount ?? 0) === 1 ? "" : "s"}`}
            >
              {formatNumber(project.taskCount ?? 0)} task{(project.taskCount ?? 0) === 1 ? "" : "s"}
            </span>
            {project.budget && (
              <span className="hidden text-xs text-muted-foreground tabular-nums sm:inline">
                {formatProjectBudget(project.budget)}
              </span>
            )}
            {project.targetDate && (
              <span className="hidden text-xs text-muted-foreground md:inline">
                {formatDate(project.targetDate)}
              </span>
            )}
            <StatusBadge status={project.status} />
            {pins.canPin && (
              <NavigationPinButton
                pinKey={projectPinKey(project)}
                label={project.name}
                pins={pins}
                className="size-6 shrink-0 hover:bg-accent"
              />
            )}
            {workspace.loaded && !workspace.enabled && (
              <>
                <MembershipAction
                  state={state}
                  pending={joinLeavePending}
                  pendingState={joinLeavePending ? membershipMutation.variables?.state : null}
                  resourceName={project.name}
                  onJoin={() => membershipMutation.mutate({
                    resourceType: "project",
                    resourceId: project.id,
                    resourceName: project.name,
                    state: "joined",
                  })}
                  onLeave={() => membershipMutation.mutate({
                    resourceType: "project",
                    resourceId: project.id,
                    resourceName: project.name,
                    state: "left",
                  })}
                />
                <StarToggle
                  size="row"
                  starred={starred}
                  pending={starPending}
                  resourceName={project.name}
                  onToggle={(next) => membershipMutation.mutate({
                    resourceType: "project",
                    resourceId: project.id,
                    resourceName: project.name,
                    starred: next,
                  })}
                />
              </>
            )}
          </div>
        }
      />
    );
  };

  if (!selectedCompanyId) {
    return <EmptyState icon={Hexagon} message="Select an organization to view projects." />;
  }

  // Keep a loaded list on screen through a failed refetch; only a real
  // failure, or an outage before the first load, replaces the page.
  if (isLoading || projectsView.kind === "reconnecting") {
    return <PageSkeleton variant="list" />;
  }
  if (projectsView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={projectsView.error}
        action="load projects"
        onRetry={projectsView.retry}
        retrying={projectsView.isFetching}
      />
    );
  }

  return (
    <div className="space-y-4">
      <ProjectsToolbar query={query} onQueryChange={setQuery} sortField={sortField} sortDir={sortDir}
        onSortChange={(field, direction) => { setSortField(field); setSortDir(direction); }} onNewProject={openNewProject} />
      {isCategoryAdmin && (
        <div className="flex justify-end">
          <Button size="sm" variant="ghost" onClick={() => setManageCategoriesOpen(true)}>
            <Tags className="h-4 w-4 mr-1" />
            Manage categories
          </Button>
        </div>
      )}

      {isCategoryAdmin && selectedCompanyId && (
        <ManageCategoriesDialog
          open={manageCategoriesOpen}
          onOpenChange={setManageCategoriesOpen}
          companyId={selectedCompanyId}
        />
      )}

      {pins.error && <p role="alert" className="text-sm text-destructive">{pins.error}</p>}

      {!isLoading && projects.length === 0 && (
        <EmptyState
          icon={Hexagon}
          graphic={<ArtifactEmptyGraphic stack />}
          message="No projects yet."
          action="Create project"
          hideActionIcon
          onAction={openNewProject}
        />
      )}

      {projects.length > 0 && sortedProjects.length === 0 && <p className="text-sm text-muted-foreground">No projects match your search.</p>}

      {sortedProjects.length > 0 && (
        <div className="space-y-6">
          {([
            ["My Projects", groupedProjects.mine],
            ["Other Projects", groupedProjects.other],
          ] as const).map(([label, sectionProjects]) => {
            if (sectionProjects.length === 0) return null;

            return (
              <section key={label} className="space-y-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-medium">{label}</h2>
                  <span className="text-xs text-muted-foreground">
                    {sectionProjects.length} project{sectionProjects.length === 1 ? "" : "s"}
                  </span>
                </div>
                {isCategoryAdmin && categories.length > 0 ? (
                  <div className="space-y-3">
                    {groupProjectsByCategory(sectionProjects, categories).map((group) => (
                      <div key={group.key} className="space-y-1">
                        <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                          {group.label}
                        </h3>
                        <Card className="block py-0 overflow-hidden divide-y divide-border">
                          {group.projects.map((project) => renderProjectRow(project))}
                        </Card>
                      </div>
                    ))}
                  </div>
                ) : (
                  <Card className="block py-0 overflow-hidden divide-y divide-border">
                    {sectionProjects.map((project) => renderProjectRow(project))}
                  </Card>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
