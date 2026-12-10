declare namespace Express {
  interface Request {
    /** The caller that passed service-auth. Only "ilovelawyer-api" for now. */
    service?: string;
  }
}
