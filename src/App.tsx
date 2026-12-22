import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { queryClient } from "@/app/queries";
import { router } from "@/router";
import { theme } from "@/theme";

// Toasts shown before it has loaded wait in Mantine's store.
const Toaster = lazy(() => import("@/ui/Toaster"));

export function App() {
  return (
    // No runtime <style> injection: CSS variables and global classes are
    // static (styles.css + app.css) so the CSP can stay style-src 'self'.
    <MantineProvider theme={theme} defaultColorScheme="auto" withCssVariables={false} withGlobalClasses={false}>
      <Suspense fallback={null}>
        <Toaster />
      </Suspense>
      <QueryClientProvider client={queryClient}>
        <ModalsProvider>
          <RouterProvider router={router} />
        </ModalsProvider>
      </QueryClientProvider>
    </MantineProvider>
  );
}
