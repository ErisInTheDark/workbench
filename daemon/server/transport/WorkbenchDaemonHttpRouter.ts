/*
 * Exports:
 * - WorkbenchDaemonHttpRouterOptions: reloadable HTTP controller ports owned by one route registry.
 * - default WorkbenchDaemonHttpRouter: own connection admission and dispatch reloadable daemon HTTP routes.
 */
import type http from "node:http";
import { isLoopbackConnection } from "workbench-shared/http/loopback-connection";
import { GIT_PEER_ROUTES } from "workbench-shared/workbench/git/git-peer-contracts";
import { PROJECT_IMAGE_ROUTE } from "../project/WorkbenchProjectFileController";
import { LOCAL_IMAGE_ROUTE } from "../transcript/WorkbenchLocalImageController";
import { THREAD_FILE_UPLOAD_ROUTE } from "../thread-files/ThreadFileUploadRoute";

interface HttpController {
  handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void>;
}

interface ProjectSnapshotHttpController {
  handleTreeHttpRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void>;
}

interface ProjectFilesHttpController {
  handleImageHttpRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void>;
}

interface ProjectCatalogHttpController extends HttpController {
  handleIconHttpRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void>;
}

export interface WorkbenchDaemonHttpRouterOptions {
  agentCommand: HttpController;
  gitArc: HttpController;
  gitPeer: HttpController;
  /** Image files agents read, served live from disk by absolute path. */
  localImages?: HttpController;
  mcp: HttpController;
  projectCatalog: ProjectCatalogHttpController;
  /** Project images by project path, as on disk or as committed. */
  projectFiles: ProjectFilesHttpController;
  projectSnapshot: ProjectSnapshotHttpController;
  threadGit: HttpController;
  /** Files users attach, streamed here by the app when their message is sent. */
  threadFileUploads?: HttpController;
  transcriptAssets?: HttpController;
  /** Vis pages and their build-root files, which the app's vis origin forwards here. */
  vis?: HttpController;
}

interface RouteDefinition {
  errorMessage: string;
  handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void>;
  methods: readonly string[] | null;
  path: string;
}

function sendJson(response: http.ServerResponse, statusCode: number, payload: object) {
  if (response.destroyed || response.writableEnded) return;
  response.statusCode = statusCode;
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(payload));
}

export default class WorkbenchDaemonHttpRouter {
  private readonly routes: readonly RouteDefinition[];

  constructor(private readonly options: WorkbenchDaemonHttpRouterOptions) {
    this.routes = [
      {
        errorMessage: "Git arc request failed.",
        handle: (request, response) => options.gitArc.handleHttpRequest(request, response),
        methods: ["POST"],
        path: "/daemon/git-arc",
      },
      ...Object.values(GIT_PEER_ROUTES).map(path => ({
        errorMessage: "Peer Git request failed.",
        handle: (request: http.IncomingMessage, response: http.ServerResponse) => options.gitPeer.handleHttpRequest(request, response),
        methods: ["POST"],
        path,
      })),
      {
        errorMessage: "Thread Git request failed.",
        handle: (request, response) => options.threadGit.handleHttpRequest(request, response),
        methods: ["POST"],
        path: "/daemon/thread-git",
      },
      {
        errorMessage: "Agent command failed.",
        handle: (request, response) => options.agentCommand.handleHttpRequest(request, response),
        methods: ["POST"],
        path: "/daemon/agent-command",
      },
      {
        errorMessage: "Workbench MCP request failed.",
        handle: (request, response) => options.mcp.handleHttpRequest(request, response),
        methods: ["GET", "POST", "DELETE"],
        path: "/daemon/mcp",
      },
      {
        errorMessage: "Project discovery failed.",
        handle: (request, response) => options.projectCatalog.handleHttpRequest(request, response),
        methods: ["GET"],
        path: "/daemon/projects",
      },
      {
        errorMessage: "Project tree request failed.",
        handle: (request, response) => options.projectSnapshot.handleTreeHttpRequest(request, response),
        methods: ["GET"],
        path: "/daemon/tree",
      },
      {
        errorMessage: "Project image request failed.",
        handle: (request, response) => options.projectFiles.handleImageHttpRequest(request, response),
        methods: ["GET"],
        path: PROJECT_IMAGE_ROUTE,
      },
      ...(options.threadFileUploads ? [{
        errorMessage: "File upload failed.",
        handle: options.threadFileUploads.handleHttpRequest.bind(options.threadFileUploads),
        methods: ["PUT"],
        path: THREAD_FILE_UPLOAD_ROUTE,
      }] : []),
      ...(options.localImages ? [{
        errorMessage: "Local image request failed.",
        handle: options.localImages.handleHttpRequest.bind(options.localImages),
        methods: ["GET"],
        path: LOCAL_IMAGE_ROUTE,
      }] : []),
    ];
  }

  async admitUpgrade(request: http.IncomingMessage) {
    if (isLoopbackConnection(request.socket)) return !request.socket.destroyed;
    request.socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return false;
  }

  async admitHttp(request: http.IncomingMessage, response: http.ServerResponse) {
    if (isLoopbackConnection(request.socket)) return true;
    response.setHeader("Connection", "close");
    sendJson(response, 403, { error: "Workbench is available only through localhost or Tailscale." });
    return false;
  }

  async handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse) {
    if (!await this.admitHttp(request, response)) return;
    const requestUrl = new URL(request.url ?? "/", "http://localhost");
    if (requestUrl.searchParams.has("wb-daemon")) {
      requestUrl.searchParams.delete("wb-daemon");
      request.url = `${requestUrl.pathname}${requestUrl.search}`;
    }
    const requestPath = requestUrl.pathname;
    if (request.method === "GET" && requestPath.startsWith("/daemon/project-icons/")) {
      try {
        await this.options.projectCatalog.handleIconHttpRequest(request, response);
      } catch (error) {
        sendJson(response, 500, { error: error instanceof Error ? error.message : "Project icon request failed." });
      }
      return;
    }
    if (this.options.transcriptAssets && request.method === "GET" && requestPath.startsWith("/daemon/transcript-assets/")) {
      try {
        await this.options.transcriptAssets.handleHttpRequest(request, response);
      } catch (error) {
        sendJson(response, 500, { error: error instanceof Error ? error.message : "Transcript asset request failed." });
      }
      return;
    }
    if (this.options.vis && (request.method === "GET" || request.method === "HEAD") && requestPath.startsWith("/daemon/vis/")) {
      try {
        await this.options.vis.handleHttpRequest(request, response);
      } catch (error) {
        if (!response.headersSent) sendJson(response, 500, { error: error instanceof Error ? error.message : "Vis page request failed." });
        else if (!response.writableEnded) response.destroy();
      }
      return;
    }
    const route = this.routes.find((candidate) => (
      candidate.path === requestPath
      && (candidate.methods === null || candidate.methods.includes(request.method ?? ""))
    ));
    if (!route) {
      sendJson(response, 404, { error: "Not found" });
      return;
    }

    try {
      await route.handle(request, response);
    } catch (error) {
      if (!response.headersSent) {
        sendJson(response, 500, { error: error instanceof Error ? error.message : route.errorMessage });
      } else if (!response.writableEnded) {
        response.end();
      }
    }
  }
}
