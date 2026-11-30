import { createSandboxHandler } from '../../../../lib/sandbox';

const handler = process.env.NODE_ENV === 'development' ? createSandboxHandler() : null;

function handle(request: Request) {
  return handler?.(request) ?? new Response(null, { status: 404 });
}

export { handle as GET, handle as POST };
