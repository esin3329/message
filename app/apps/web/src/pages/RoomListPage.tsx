import {
  useState,
  type FormEvent,
  type ReactElement,
} from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { api } from "../api";
import { useAuth } from "../hooks/AuthContext";
import { ThemeToggle } from "../components/Inputs";
import { RoomListItem } from "../components/RoomListItem";
import { useLoadMoreSentinel } from "../hooks/useLoadMoreSentinel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useFocusOnMount } from "../hooks/useFocusOnMount";
import { rateLimitMessage } from "../rateLimitMessage";
import type { RoomPage } from "../types";

// C2: one keyset page of rooms. Both sections share the shape; "mine" adds unread and preview.
async function fetchRooms(
  query: Record<string, string>,
  cursor: string | undefined,
): Promise<RoomPage> {
  const response = await api.api.rooms.$get({
    query: cursor ? { ...query, cursor } : query,
  });
  if (!response.ok) throw new Error("대화방 목록을 불러오지 못했습니다");
  const page = await response.json();
  if (!Array.isArray(page.rooms))
    throw new Error("대화방 목록 응답 형식이 올바르지 않습니다");
  return page;
}

export default function RoomListPage(): ReactElement {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  useDocumentTitle("대화방");
  const headingRef = useFocusOnMount<HTMLHeadingElement>();
  const [roomName, setRoomName] = useState("");
  const [browseSearch, setBrowseSearch] = useState("");
  const [error, setError] = useState("");
  const mineQuery = useInfiniteQuery({
    queryKey: ["rooms", "mine"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      fetchRooms({ mine: "true", sort: "active", limit: "30" }, pageParam),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  const browseQuery = useInfiniteQuery({
    queryKey: ["rooms", "browse", browseSearch],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      fetchRooms(
        {
          sort: "active",
          limit: "30",
          ...(browseSearch ? { q: browseSearch } : {}),
        },
        pageParam,
      ),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  const mineRooms = mineQuery.data?.pages.flatMap((page) => page.rooms) ?? [];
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
    setError("");
    const response = await api.api.rooms.$post({ json: { name: roomName } });
    if (!response.ok) {
      setError(rateLimitMessage(response) ?? "대화방을 만들지 못했습니다");
      return;
    }
    const room = await response.json();
    await queryClient.invalidateQueries({ queryKey: ["rooms"] });
    navigate(`/rooms/${room.id}`);
  }
  async function joinRoom(roomId: string): Promise<void> {
    const response = await api.api.rooms[":id"].members.me.$post({
      param: { id: roomId },
    });
    if (!response.ok) {
      setError("대화방에 참여하지 못했습니다");
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ["rooms"] });
    navigate(`/rooms/${roomId}`);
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
            required
            placeholder="새 대화방 이름"
            value={roomName}
            onChange={(event) => setRoomName(event.target.value)}
          />
          <button type="submit" className="primary-button">
            새 방 만들기 <span aria-hidden="true">+</span>
          </button>
        </form>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {mineQuery.isPending ? (
          <p className="empty-state">대화방을 불러오는 중…</p>
        ) : mineQuery.isError ? (
          <p className="form-error" role="alert">
            {mineQuery.error.message}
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
            value={browseSearch}
            onChange={(event) => setBrowseSearch(event.target.value)}
          />
          <button type="submit" className="quiet-button">
            검색
          </button>
        </form>
        {browseQuery.isPending ? (
          <p className="empty-state">대화방을 불러오는 중…</p>
        ) : browseQuery.isError ? (
          <p className="form-error" role="alert">
            {browseQuery.error.message}
          </p>
        ) : browseRooms.length ? (
          <div className="room-list">
            {browseRooms.map((room) => (
              <div className="room-row" key={room.id}>
                <RoomListItem room={room} mine={false} />
                {room.isMember ? (
                  <Link className="join-link" to={`/rooms/${room.id}`}>
                    열기
                  </Link>
                ) : (
                  <button
                    className="join-link"
                    onClick={() => {
                      void joinRoom(room.id);
                    }}
                  >
                    참여하기
                  </button>
                )}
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
