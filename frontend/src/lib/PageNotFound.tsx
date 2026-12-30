import { useLocation, useNavigate } from 'react-router';

export default function PageNotFound() {
  const location = useLocation();
  const navigate = useNavigate();
  const pageName = location.pathname.substring(1);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="w-full max-w-md">
        <div className="space-y-6 text-center">
          {/* 404 Error Code */}
          <div className="space-y-2">
            <h1 className="text-7xl font-light text-muted-foreground">404</h1>
            <div className="mx-auto h-0.5 w-16 border-edge" />
          </div>

          {/* Main Message */}
          <div className="space-y-3">
            <h2 className="text-2xl font-medium text-foreground">Page Not Found</h2>
            <p className="leading-relaxed text-muted-foreground">
              The page <span className="font-medium text-foreground">"{pageName}"</span> could not
              be found in this application.
            </p>
          </div>

          {/* Action Button */}
          <div className="pt-6">
            <button
              onClick={() => {
                void navigate('/');
              }}
              className="inline-flex items-center rounded-lg bg-surface-elevated px-4 py-2 text-sm font-medium text-foreground transition-colors duration-200 border-edge hover:bg-subtle-tint hover:border-edge-strong focus:ring-2 focus:ring-white/[0.20] focus:ring-offset-2 focus:outline-hidden"
            >
              <svg className="mr-2 h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"
                />
              </svg>
              Go Home
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
