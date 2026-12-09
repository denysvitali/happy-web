import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { Notifications } from "@mantine/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { AuthProvider } from "@/app/auth";
import { router } from "@/router";
import { theme } from "@/theme";

// networkMode "always": TanStack's default parks queries/mutations after any
// `offline` event until an `online` one, but navigator.onLine lies on
// VPN-only routes (see `linkOf`), which left e.g. the file browser on its
// skeleton forever without ever sending the RPC. Real failures still error.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 2, refetchOnWindowFocus: false, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
});

export function App() {
  return (
    // No runtime <style> injection: CSS variables and global classes are
    // static (styles.css + app.css) so the CSP can stay style-src 'self'.
    <MantineProvider theme={theme} defaultColorScheme="auto" withCssVariables={false} withGlobalClasses={false}>
      <Notifications position="top-center" autoClose={4000} containerWidth={400} />
      <QueryClientProvider client={queryClient}>
        <ModalsProvider>
          <AuthProvider>
            <RouterProvider router={router} />
          </AuthProvider>
        </ModalsProvider>
      </QueryClientProvider>
    </MantineProvider>
  );
}
