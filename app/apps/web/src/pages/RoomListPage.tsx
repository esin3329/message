import { useRef, useState, type FormEvent, type ReactElement } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { api } from "../api";
import { useAuth } from "../hooks/AuthContext";
import { ThemeToggle } from "../components/Inputs";
import { RoomListItem } from "../components/RoomListItem";
import { useLoadMoreSentinel } from "../hooks/useLoadMoreSentinel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useFocusOnMount } from "../hooks/useFocusOnMount";
import { useRoomListRealtime } from "../hooks/useRoomListRealtime";
import { ApiRequestError, errorMessage, requestError } from "../errorMessages";
import type { RoomPage } from "../types";

// C2: one keyset page of rooms. The server applies the membership filter before pagination.
async function fetchRooms(
  query: { scope: "mine" | "discover"; q?: string },
  cursor: string | undefined,
): Promise<RoomPage> {
  const response = await api.api.rooms.$get({
    query: { ...query, ...(cursor ? { cursor } : {}) },
  });
  if (!response.ok) throw await requestError(response);
  const page = await response.json();
  if (!Array.isArray(page.rooms)) throw new ApiRequestError("UNKNOWN", 200);
  return page;
}

// F6: how many suggested rooms a newcomer sees (the most active ones, C2).
const suggestedRoomCount = 3;

export default function RoomListPage(): ReactElement {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  useDocumentTitle("대화방");
  const headingRef = useFocusOnMount<HTMLHeadingElement>();
  const [roomName, setRoomName] = useState("");
  const [browseSearch, setBrowseSearch] = useState("");
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const newRoomInput = useRef<HTMLInputElement>(null);
  const mineQuery = useInfiniteQuery({
    queryKey: ["rooms", "mine"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => fetchRooms({ scope: "mine" }, pageParam),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    // F3: coming back to the tab shows the current lists.
    refetchOnWindowFocus: true,
  });
  const discoverRooms = (q: string) => ({
    queryKey: ["rooms", "discover", q],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
      fetchRooms({ scope: "discover", ...(q ? { q } : {}) }, pageParam),
    getNextPageParam: (lastPage: RoomPage) => lastPage.nextCursor ?? undefined,
    refetchOnWindowFocus: true,
  });
  const browseQuery = useInfiniteQuery(discoverRooms(browseSearch.trim()));
  const { mineUnverified } = useRoomListRealtime(user?.id);
  const mineRooms = mineQuery.data?.pages.flatMap((page) => page.rooms) ?? [];
  // F6: the user is known to have no joined room. An empty cache is not enough: the list must
  // have loaded without error, nothing may be refetching it (focus, invalidation, a failed
  // retry), and no notice about this user's own memberships may be waiting for its refetch.
  // Otherwise a stale "empty" would send a user who just joined or created a room back to the
  // newcomer guide.
  // The suggestions are the unfiltered discover list — the same cache entry as the browse list
  // when no search is typed, so the realtime patches reach both.
  const noRoomsYet =
    mineQuery.isSuccess &&
    !mineQuery.isFetching &&
    !mineUnverified &&
    mineRooms.length === 0;
  const suggestionsQuery = useInfiniteQuery({
    ...discoverRooms(""),
    enabled: noRoomsYet,
  });
  const suggestedRooms = (
    suggestionsQuery.data?.pages.flatMap((page) => page.rooms) ?? []
  ).slice(0, suggestedRoomCount);
  const browseRooms =
    browseQuery.data?.pages.flatMap((page) => page.rooms) ?? [];

  const mineSentinel = useLoadMoreSentinel(() => {
    if (mineQuery.hasNextPage && !mineQuery.isFetchingNextPage)
      void mineQuery.fetchNextPage();
  });
  const browseSentinel = useLoadMoreSentinel(() => {
    if (browseQuery.hasNextPage && !browseQuery.isFetchingNextPage)
      void browseQuery.fetchNextPage();
  });

  async function createRoom(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    // The ref closes the gap before the disabled button is rendered (Enter pressed twice).
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    setError("");
    try {
      const response = await api.api.rooms.$post({ json: { name: roomName } });
      if (!response.ok) throw await requestError(response);
      const room = await response.json();
      await queryClient.invalidateQueries({ queryKey: ["rooms"] });
      navigate(`/rooms/${room.id}`);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  return (
    <main className="app-shell">
      <header className="app-header">
        <Link className="brand" to="/rooms">
          <span className="brand-icon">m</span> 모아
        </Link>
        <div className="header-actions">
          <ThemeToggle />
          <span className="user-chip">
            <span className="avatar">
              {user?.username.slice(0, 1).toUpperCase()}
            </span>
            {user?.username}
          </span>
          <button
            className="quiet-button"
            onClick={async () => {
              await logout();
              navigate("/login");
            }}
          >
            로그아웃
          </button>
        </div>
      </header>
      <section className="welcome-panel">
        <div>
          <span className="eyebrow">YOUR SPACE</span>
          <h1 ref={headingRef} tabIndex={-1}>
            어떤 이야기를 나눌까요?
          </h1>
          <p>관심 있는 대화방에 참여하거나 새 대화를 시작해 보세요.</p>
        </div>
        <div className="welcome-illustration" aria-hidden="true">
          <span>✳</span>
          <span>•••</span>
        </div>
      </section>
      {noRoomsYet && (
        <section
          className="onboarding-panel"
          aria-labelledby="onboarding-title"
        >
          <span className="eyebrow">GET STARTED</span>
          <h2 id="onboarding-title">첫 대화를 시작해 볼까요?</h2>
          <div className="onboarding-paths">
            <div className="onboarding-path">
              <h3>추천 방 참여</h3>
              <p>요즘 대화가 활발한 방이에요.</p>
              {suggestionsQuery.isPending ? (
                <p className="onboarding-note">추천 방을 불러오는 중…</p>
              ) : suggestionsQuery.isError && !suggestionsQuery.data ? (
                <p className="form-error" role="alert">
                  {errorMessage(suggestionsQuery.error)}{" "}
                  <button
                    type="button"
                    className="quiet-button"
                    onClick={() => void suggestionsQuery.refetch()}
                  >
                    다시 시도
                  </button>
                </p>
              ) : suggestedRooms.length ? (
                <ul className="onboarding-rooms">
                  {suggestedRooms.map((room) => (
                    <li key={room.id}>
                      <Link
                        className="onboarding-room"
                        to={`/rooms/${room.id}`}
                      >
                        <strong>{room.name}</strong>
                        <small>{room.memberCount}명 참여</small>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="onboarding-note">
                  아직 둘러볼 방이 없어요. 첫 번째 방을 만들어 보세요.
                </p>
              )}
            </div>
            <div className="onboarding-path">
              <h3>새 방 만들기</h3>
              <p>이름만 정하면 바로 대화를 시작할 수 있어요.</p>
              <button
                type="button"
                className="quiet-button"
                onClick={() => newRoomInput.current?.focus()}
              >
                방 이름 정하러 가기
              </button>
            </div>
          </div>
        </section>
      )}
      <section className="room-section">
        <div className="section-heading">
          <div>
            <span className="eyebrow">MY ROOMS</span>
            <h2>내 방</h2>
          </div>
          <span className="section-count">
            {mineQuery.isPending ? "" : `${mineRooms.length}개의 대화`}
          </span>
        </div>
        <form
          className="create-room-form"
          onSubmit={(event) => {
            void createRoom(event);
          }}
        >
          <label htmlFor="new-room">새 대화방 이름</label>
          <input
            id="new-room"
            ref={newRoomInput}
            required
            placeholder="새 대화방 이름"
            value={roomName}
            onChange={(event) => setRoomName(event.target.value)}
          />
          <button
            type="submit"
            className="primary-button"
            disabled={creating}
            aria-busy={creating}
          >
            {creating ? "만드는 중…" : "새 방 만들기"}{" "}
            <span aria-hidden="true">+</span>
          </button>
        </form>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {mineQuery.isPending ? (
          <p className="empty-state">대화방을 불러오는 중…</p>
        ) : mineQuery.isError && !mineQuery.data ? (
          <p className="form-error" role="alert">
            {errorMessage(mineQuery.error)}{" "}
            <button
              type="button"
              className="quiet-button"
              onClick={() => void mineQuery.refetch()}
            >
              다시 시도
            </button>
          </p>
        ) : mineRooms.length ? (
          <div className="room-list">
            {mineRooms.map((room) => (
              <div className="room-row" key={room.id}>
                <RoomListItem room={room} mine />
              </div>
            ))}
            {mineQuery.hasNextPage && (
              <div className="load-more" ref={mineSentinel}>
                {mineQuery.isFetchingNextPage ? (
                  <p className="empty-state">불러오는 중…</p>
                ) : (
                  <button
                    type="button"
                    className="quiet-button"
                    onClick={() => void mineQuery.fetchNextPage()}
                  >
                    더 보기
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="empty-state">
            <span aria-hidden="true">✳</span>
            <h3>아직 참여한 대화방이 없어요</h3>
            <p>아래에서 관심 있는 방에 참여하거나 새 방을 만들어 보세요.</p>
          </div>
        )}
      </section>
      <section className="room-section">
        <div className="section-heading">
          <div>
            <span className="eyebrow">COMMUNITY</span>
            <h2>둘러보기</h2>
          </div>
          <span className="section-count">
            {browseQuery.isPending ? "" : `${browseRooms.length}개의 공간`}
          </span>
        </div>
        <form
          className="create-room-form"
          onSubmit={(event) => {
            event.preventDefault();
            void browseQuery.refetch();
          }}
        >
          <label htmlFor="browse-search">방 찾기</label>
          <input
            id="browse-search"
            placeholder="방 이름으로 검색"
            maxLength={80}
            value={browseSearch}
            onChange={(event) => setBrowseSearch(event.target.value)}
          />
          <button type="submit" className="quiet-button">
            검색
          </button>
        </form>
        {browseQuery.isPending ? (
          <p className="empty-state">대화방을 불러오는 중…</p>
        ) : browseQuery.isError && !browseQuery.data ? (
          <p className="form-error" role="alert">
            {errorMessage(browseQuery.error)}{" "}
            <button
              type="button"
              className="quiet-button"
              onClick={() => void browseQuery.refetch()}
            >
              다시 시도
            </button>
          </p>
        ) : browseRooms.length ? (
          <div className="room-list">
            {browseRooms.map((room) => (
              <div className="room-row" key={room.id}>
                <RoomListItem room={room} mine={false} />
              </div>
            ))}
            {browseQuery.hasNextPage && (
              <div className="load-more" ref={browseSentinel}>
                {browseQuery.isFetchingNextPage ? (
                  <p className="empty-state">불러오는 중…</p>
                ) : (
                  <button
                    type="button"
                    className="quiet-button"
                    onClick={() => void browseQuery.fetchNextPage()}
                  >
                    더 보기
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="empty-state">
            <span aria-hidden="true">✳</span>
            <h3>조건에 맞는 대화방이 없어요</h3>
            <p>다른 이름으로 찾아 보거나 첫 번째 방을 만들어 보세요.</p>
          </div>
        )}
      </section>
    </main>
  );
}
