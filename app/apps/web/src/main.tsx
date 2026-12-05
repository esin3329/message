import { Suspense, lazy, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LoadingScreen } from "./components/LoadingScreen";
import { AuthProvider, useAuth } from "./hooks/AuthContext";
import { ThemeProvider } from "./hooks/ThemeContext";
import { startWebVitals } from "./vitals";
import "./styles/tokens.css";
import "./styles/global.css";

const LoginPage = lazy(() => import("./pages/LoginPage"));
const RoomListPage = lazy(() => import("./pages/RoomListPage"));
const RoomPage = lazy(() => import("./pages/RoomPage"));
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

function ProtectedRoute({ children }: { children: ReactNode }) {
  const { user, ready, endedReason } = useAuth();
  if (!ready) return <LoadingScreen message="대화를 준비하고 있어요…" />;
  if (user) return children;
  return (
    <Navigate
      to={endedReason ? `/login?reason=${endedReason}` : "/login"}
      replace
    />
  );
}

function LoginRoute() {
  const { user, ready } = useAuth();
  if (!ready) return <LoadingScreen message="대화를 준비하고 있어요…" />;
  return user ? <Navigate to="/rooms" replace /> : <LoginPage />;
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <ThemeProvider>
          <BrowserRouter>
            <Suspense
              fallback={<LoadingScreen message="화면을 불러오는 중…" />}
            >
              <Routes>
                <Route element={<LoginRoute />}>
                  <Route path="/login" />
                  <Route path="/signup" />
                </Route>
                <Route
                  path="/rooms"
                  element={
                    <ProtectedRoute>
                      <RoomListPage />
                    </ProtectedRoute>
                  }
                />
                <Route
                  path="/rooms/:roomId"
                  element={
                    <ProtectedRoute>
                      <RoomPage />
                    </ProtectedRoute>
                  }
                />
                <Route path="*" element={<Navigate to="/rooms" replace />} />
              </Routes>
            </Suspense>
          </BrowserRouter>
        </ThemeProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
// E3: field Web Vitals. A no-op unless the build enables it and this page load is sampled.
startWebVitals();
