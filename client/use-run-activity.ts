import { useRpc } from "@getpaseo/plugin/client";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { flowRunsPageRpc } from "../shared/flow-snapshots";
import { unwrapResult } from "../shared/rpc";
import { countRuns } from "./run-attention";

/** All three surfaces share the same paginated snapshot for the selected project. */
export function useRunActivity(hostId: string, project: string | null) {
  const read = useRpc(flowRunsPageRpc);
  const query = useInfiniteQuery({
    queryKey: ["zelqio.flow.run-activity", hostId, project],
    queryFn: async ({ pageParam }) => unwrapResult(await read({ limit: 100, ...(pageParam ? { cursor: pageParam } : {}), ...(project ? { projectKey: project } : {}) })),
    initialPageParam: "",
    getNextPageParam: last => last.nextCursor ?? undefined,
    refetchInterval: 15_000,
    retry: false,
  });
  const { fetchNextPage, hasNextPage, isFetching, isError } = query;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) void fetchNextPage({ cancelRefetch: false });
  }, [fetchNextPage, hasNextPage, isFetching, isError]);
  const runs = useMemo(() => {
    // A run updated during pagination can occur on two pages. The first page occurrence is newest.
    const seen = new Set<string>();
    return query.data?.pages.flatMap(page => page.items).filter(run => {
      if (seen.has(run.id)) return false;
      seen.add(run.id);
      return true;
    }) ?? [];
  }, [query.data]);
  const counts = useMemo(() => countRuns(runs), [runs]);
  return { query, runs, counts, first: query.data?.pages[0] };
}
